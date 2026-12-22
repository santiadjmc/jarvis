@TestOn('vm')
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'package:jarvis/autonomy/autonomy_controller.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/chat/draft_controller.dart';
import 'package:jarvis/chat/sessions_controller.dart';
import 'package:jarvis/core/app_config.dart';
import 'package:jarvis/data/data_controller.dart';
import 'package:jarvis/home/agenda_controller.dart';
import 'package:jarvis/home/weather_controller.dart';
import 'package:jarvis/models/models_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/attachments/attachment_service.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../support/attachment_fakes.dart';
import '../support/data_fakes.dart';

final _repoRoot = Directory.current.parent.parent;
final _tsx = File('${_repoRoot.path}/node_modules/.bin/tsx');
final _script = File('${_repoRoot.path}/src/backend/tests/mobileTestServer.ts');

final _png = base64Decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');

class TestServer {
  TestServer(this.process, this.host, this.adminKey, this.viewerKey);

  final Process process;
  final String host;
  final String adminKey;
  final String viewerKey;

  static Future<TestServer> start() async {
    final process = await Process.start(_tsx.path, [_script.path], workingDirectory: _repoRoot.path);
    final ready = Completer<TestServer>();
    final stderrText = StringBuffer();
    process.stderr.transform(utf8.decoder).listen(stderrText.write);
    process.stdout.transform(utf8.decoder).transform(const LineSplitter()).listen((line) {
      if (!line.startsWith('{"host"') || ready.isCompleted) return;
      final json = jsonDecode(line) as Map<String, dynamic>;
      ready.complete(TestServer(process, json['host'] as String, json['adminKey'] as String, json['viewerKey'] as String));
    });
    unawaited(process.exitCode.then((code) {
      if (!ready.isCompleted) ready.completeError(StateError('Test server exited with $code: $stderrText'));
    }));
    return ready.future.timeout(const Duration(seconds: 120), onTimeout: () {
      process.kill();
      throw StateError('Test server did not start: $stderrText');
    });
  }

  Future<void> stop() async {
    process.kill(ProcessSignal.sigterm);
    await process.exitCode.timeout(const Duration(seconds: 15), onTimeout: () {
      process.kill(ProcessSignal.sigkill);
      return -1;
    });
  }
}

Future<void> until(bool Function() done, {String what = 'condition', Duration timeout = const Duration(seconds: 20)}) async {
  final deadline = DateTime.now().add(timeout);
  while (!done()) {
    if (DateTime.now().isAfter(deadline)) throw TimeoutException('Timed out waiting for $what');
    await Future<void>.delayed(const Duration(milliseconds: 25));
  }
}

Future<ProviderContainer> connectClient(TestServer server, String key, String deviceName, {List<Override> overrides = const []}) async {
  final container = ProviderContainer(overrides: overrides);
  addTearDown(container.dispose);
  final settings = container.read(settingsControllerProvider.notifier);
  await settings.loaded;
  await settings.save(allowInsecureWs: true, deviceName: deviceName);
  final ok = await container.read(connectionControllerProvider.notifier).connect(server.host, key);
  expect(ok, true, reason: 'connect to the local Jarvis server');
  return container;
}

bool _turnDone(ProviderContainer c) {
  final messages = c.read(chatControllerProvider).messages;
  return messages.isNotEmpty && messages.last.role != MessageRole.user && messages.last.complete;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  HttpOverrides.global = null;
  final missing = !_tsx.existsSync() || !_script.existsSync() ? 'run npm ci at the repository root to enable the server integration test' : null;

  late TestServer server;
  late ProviderContainer admin;
  late ProviderContainer tablet;
  late ProviderContainer viewer;
  String? sessionId;
  String? imageSessionId;
  String? imageRef;

  setUpAll(() async {
    SharedPreferences.setMockInitialValues({});
    server = await TestServer.start();
    admin = await connectClient(server, server.adminKey, 'phone-admin');
    tablet = await connectClient(server, server.adminKey, 'tablet');
    viewer = await connectClient(server, server.viewerKey, 'viewer');
    admin.read(sessionsControllerProvider);
    tablet.read(sessionsControllerProvider);
    admin.read(chatControllerProvider);
    tablet.read(chatControllerProvider);
  });

  tearDownAll(() async {
    admin.dispose();
    tablet.dispose();
    viewer.dispose();
    await server.stop();
  });

  test('connects and reads the autonomy level and admin flag from the server', () {
    final admin0 = admin.read(connectionControllerProvider);
    expect(admin0.status, ConnectionStatus.connected);
    expect(admin0.autonomy, Autonomy.ask);
    expect(admin0.autonomyReported, true);
    expect(admin0.admin, true);
    expect(admin0.features, contains('models'));
    final view = viewer.read(autonomyViewProvider);
    expect(view.admin, false);
    expect(view.readOnly, true);
    expect(view.canChoose(Autonomy.on), false);
    expect(view.canChoose(Autonomy.ask), true);
    expect(admin.read(autonomyViewProvider).canChoose(Autonomy.full), true);
  }, skip: missing);

  test('lists models with their vision capability', () async {
    await admin.read(modelsControllerProvider.notifier).refresh();
    final models = admin.read(modelsControllerProvider);
    expect(models.supported, true);
    expect(models.find('fake/fake-vision')!.capabilities, contains('vision'));
    expect(models.find('fake/fake-fast')!.capabilities, isNot(contains('vision')));
  }, skip: missing);

  test('sends a message, then lists the conversation and opens its history', () async {
    final chat = admin.read(chatControllerProvider.notifier);
    expect(await chat.send('hello jarvis', model: 'fake/fake-fast'), true);
    await until(() => _turnDone(admin), what: 'the reply');
    final reply = admin.read(chatControllerProvider).messages.last;
    expect(reply.content, 'echo: hello jarvis');
    sessionId = admin.read(chatControllerProvider).sessionId;

    final sessions = admin.read(sessionsControllerProvider.notifier);
    await sessions.reload();
    final listed = admin.read(sessionsControllerProvider).items.where((s) => s.sessionId == sessionId);
    expect(listed, isNotEmpty);
    expect(listed.first.messageCount, greaterThanOrEqualTo(2));
    expect(listed.first.preview, isNotEmpty);

    chat.newChat();
    expect(admin.read(chatControllerProvider).messages, isEmpty);
    await chat.openSession(sessionId!);
    final opened = admin.read(chatControllerProvider);
    expect(opened.historyLoaded, true);
    expect(opened.historyError, isNull);
    expect(opened.messages.map((m) => m.role), [MessageRole.user, MessageRole.assistant]);
    expect(opened.messages.first.content, 'hello jarvis');
    expect(opened.messages.last.content, 'echo: hello jarvis');
    expect(opened.messages.every((m) => m.restored), true);
  }, skip: missing);

  test('a conversation started on another device shows up live and can be opened', () async {
    final other = tablet.read(chatControllerProvider.notifier);
    expect(await other.send('from the tablet', model: 'fake/fake-fast'), true);
    await until(() => _turnDone(tablet), what: 'the tablet reply');
    final tabletSession = tablet.read(chatControllerProvider).sessionId;
    await until(() => admin.read(sessionsControllerProvider).items.any((s) => s.sessionId == tabletSession), what: 'live session_updated on the phone');
    await admin.read(chatControllerProvider.notifier).openSession(tabletSession!);
    expect(admin.read(chatControllerProvider).messages.first.content, 'from the tablet');
    await admin.read(chatControllerProvider.notifier).openSession(sessionId!);
    expect(admin.read(chatControllerProvider).sessionId, sessionId);
  }, skip: missing);

  test('uploads an image over HTTP, sends it image-only, and the history shows it again', () async {
    final chat = admin.read(chatControllerProvider.notifier);
    chat.newChat();
    imageSessionId = admin.read(chatControllerProvider).sessionId;
    final draft = admin.read(draftControllerProvider.notifier);
    await draft.addFiles([MemoryFile(Uint8List.fromList(_png), 'pixel.png', 'image/png')]);
    await until(() => admin.read(draftControllerProvider).ready.length == 1, what: 'the upload');
    imageRef = admin.read(draftControllerProvider).ready.single.ref;
    expect(imageRef, isNotEmpty);

    expect(await chat.send('', model: 'fake/fake-vision'), true);
    expect(admin.read(draftControllerProvider).attachments, isEmpty);
    await until(() => _turnDone(admin), what: 'the vision reply');
    expect(admin.read(chatControllerProvider).messages.last.content, 'I can see 1 image.');

    chat.newChat();
    await chat.openSession(imageSessionId!);
    final user = admin.read(chatControllerProvider).messages.first;
    expect(user.role, MessageRole.user);
    expect(user.content, '');
    expect(user.attachments.single.isImage, true);
    expect(user.attachments.single.ref, imageRef);

    final transport = admin.read(attachmentTransportProvider);
    expect(await transport.fetch(imageRef!), _png);
  }, skip: missing);

  test('a text file is attached, read by the model as inline text and listed in the history', () async {
    final chat = admin.read(chatControllerProvider.notifier);
    chat.newChat();
    final id = admin.read(chatControllerProvider).sessionId!;
    await admin.read(draftControllerProvider.notifier).addFiles([XFile.fromData(Uint8List.fromList(utf8.encode('line one\nline two')), name: 'notes.txt', mimeType: 'text/plain').asMemory('notes.txt', 'text/plain', 'line one\nline two')]);
    await until(() => admin.read(draftControllerProvider).ready.length == 1, what: 'the text upload');
    expect(await chat.send('what is in the file', model: 'fake/fake-fast'), true);
    await until(() => _turnDone(admin), what: 'the reply');
    chat.newChat();
    await chat.openSession(id);
    final user = admin.read(chatControllerProvider).messages.first;
    expect(user.content, 'what is in the file');
    expect(user.attachments.single.name, 'notes.txt');
    expect(user.attachments.single.inlineText, 'line one\nline two');
  }, skip: missing);

  test('upload and send errors come back as readable messages', () async {
    final transport = admin.read(attachmentTransportProvider);
    await expectLater(
      transport.upload('huge.png', 'image/png', Uint8List.fromList([..._png, ...Uint8List(21 * 1024 * 1024)])),
      throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'ATTACHMENT_TOO_LARGE')),
    );
    await expectLater(
      transport.upload('fake.png', 'image/png', Uint8List.fromList([1, 2, 3, 4])),
      throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'ATTACHMENT_UNSUPPORTED')),
    );
    await expectLater(
      transport.fetch('does-not-exist'),
      throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'ATTACHMENT_NOT_FOUND')),
    );
    final wrongKey = HttpAttachmentTransport(host: server.host.startsWith('http') ? server.host : 'http://${server.host}', apiKey: 'jvs_wrong', allowInsecure: true);
    await expectLater(wrongKey.upload('a.png', 'image/png', Uint8List.fromList(_png)), throwsA(isA<AttachmentException>()));

    final fresh = await connectClient(server, server.adminKey, 'phone-2');
    final chat = fresh.read(chatControllerProvider.notifier);
    await fresh.read(draftControllerProvider.notifier).addFiles([MemoryFile(Uint8List.fromList(_png), 'pixel.png', 'image/png')]);
    await until(() => fresh.read(draftControllerProvider).ready.length == 1, what: 'the upload');
    expect(await chat.send('look', model: 'fake/fake-fast'), true);
    await until(() => _turnDone(fresh), what: 'the server refusal');
    final failed = fresh.read(chatControllerProvider).messages.last;
    expect(failed.errorMessage, contains('does not accept images'));
  }, skip: missing);

  test('changes the autonomy level and every device sees it live', () async {
    final controller = admin.read(autonomyControllerProvider.notifier);
    expect(await controller.setLevel(Autonomy.on), true);
    await until(() => viewer.read(connectionControllerProvider).autonomy == Autonomy.on, what: 'the viewer to see auto-approve');
    expect(admin.read(autonomyViewProvider).level, Autonomy.on);

    expect(await controller.setLevel(Autonomy.full), true);
    await until(() => viewer.read(connectionControllerProvider).autonomy == Autonomy.full, what: 'the viewer to see full');

    final viewerController = viewer.read(autonomyControllerProvider.notifier);
    expect(viewer.read(autonomyViewProvider).canChoose(Autonomy.on), false);
    expect(viewer.read(autonomyViewProvider).canChoose(Autonomy.ask), true);
    expect(viewer.read(autonomyViewProvider).canLower, true);
    expect(await viewerController.lower(), true);
    await until(() => admin.read(connectionControllerProvider).autonomy == Autonomy.ask, what: 'the admin to see the viewer lower it');
    expect(admin.read(autonomyViewProvider).level, Autonomy.ask);

    expect(await viewerController.setLevel(Autonomy.on), false);
    expect(viewer.read(autonomyControllerProvider).error, contains('admin'));
    expect(viewer.read(connectionControllerProvider).autonomy, Autonomy.ask);
  }, skip: missing);

  test('renames and deletes a conversation, and the other device follows', () async {
    final sessions = admin.read(sessionsControllerProvider.notifier);
    await sessions.reload();
    expect(await sessions.rename(sessionId!, 'Hello chat'), isNull);
    await sessions.reload();
    expect(admin.read(sessionsControllerProvider).items.firstWhere((s) => s.sessionId == sessionId).title, 'Hello chat');
    await tablet.read(sessionsControllerProvider.notifier).reload();
    final searchHit = tablet.read(sessionsControllerProvider.notifier);
    await searchHit.setQuery('Hello chat');
    expect(tablet.read(sessionsControllerProvider).items.map((s) => s.sessionId), contains(sessionId));
    await searchHit.setQuery('');

    expect(await sessions.remove(sessionId!), isNull);
    expect(admin.read(sessionsControllerProvider).items.any((s) => s.sessionId == sessionId), false);
    await until(() => !tablet.read(sessionsControllerProvider).items.any((s) => s.sessionId == sessionId), what: 'the other device to drop the deleted chat');
    await admin.read(sessionsControllerProvider.notifier).reload();
    expect(admin.read(sessionsControllerProvider).items.any((s) => s.sessionId == sessionId), false);
  }, skip: missing);
  test('reads the stats with the admin key and refuses a key without admin rights', () async {
    final data = admin.read(dataControllerProvider.notifier);
    await data.loadStats();
    final stats = admin.read(dataControllerProvider).stats!;
    expect(stats.memories.total, 46);
    expect(stats.memories.pinned, 5);
    expect(stats.memories.untrusted, 3);
    expect(stats.tasks, 3);
    expect(stats.events, 2);
    expect(stats.dbSizeBytes, isNotNull);

    await viewer.read(dataControllerProvider.notifier).refresh();
    final denied = viewer.read(dataControllerProvider);
    expect(denied.statsProblem, DataProblem.forbidden);
    expect(denied.problem, DataProblem.forbidden);
    expect(denied.stats, isNull);
  }, skip: missing);

  test('pages through memories, searches them and filters the pinned ones', () async {
    final data = admin.read(dataControllerProvider.notifier);
    await data.loadMemories();
    var s = admin.read(dataControllerProvider);
    expect(s.memories.length, 30);
    expect(s.hasMore, true);
    expect(s.memories.first.content, 'Franco drinks espresso every morning');
    await data.loadMore();
    s = admin.read(dataControllerProvider);
    expect(s.memories.length, 46);
    expect(s.hasMore, false);
    expect({for (final m in s.memories) m.id}.length, 46);

    await data.search('espresso');
    s = admin.read(dataControllerProvider);
    expect(s.memories.map((m) => m.content), ['Franco drinks espresso every morning']);
    expect(s.hasMore, false);
    await data.search('');

    await data.setPinnedOnly(true);
    s = admin.read(dataControllerProvider);
    expect(s.memories.length, 5);
    expect(s.memories.every((m) => m.pinned), true);
    expect(s.memories.map((m) => m.content), contains('Seed memory 40: note about topic 40'));
    await data.setPinnedOnly(false);
  }, skip: missing);

  test('deleting a memory needs the admin key and updates the counts', () async {
    final data = admin.read(dataControllerProvider.notifier);
    await data.loadMemories();
    await data.loadMore();
    final target = admin.read(dataControllerProvider).memories.firstWhere((m) => m.content == 'Seed memory 45: note about topic 45');

    final viewerData = viewer.read(dataControllerProvider.notifier);
    expect(await viewerData.removeMemory(target.id), false);
    expect(viewer.read(dataControllerProvider).actionError, contains('admin'));

    expect(await data.removeMemory(target.id), true);
    await until(() => admin.read(dataControllerProvider).stats?.memories.total == 45, what: 'the stats to drop');
    expect(admin.read(dataControllerProvider).memories.any((m) => m.id == target.id), false);
    await data.loadMemories();
    await data.loadMore();
    final after = admin.read(dataControllerProvider).memories;
    expect(after.length, 45);
    expect(after.any((m) => m.id == target.id), false);
    expect(await data.removeMemory(target.id), false);
  }, skip: missing);

  test('loads the agenda for the next two days and the weather', () async {
    final agenda = await admin.read(agendaControllerProvider.notifier).load();
    expect(agenda.events.map((e) => e.title), ['Dentist', 'Team lunch']);
    expect(agenda.events.first.location, 'Main Street 4');
    expect(agenda.tasks.map((t) => t.instructions), containsAll(['Send the weekly report', 'Check the backups', 'Renew the certificate']));
    final failed = agenda.tasks.firstWhere((t) => t.failed);
    expect(failed.lastError, 'The renewal endpoint timed out');
    expect(agenda.tasks.firstWhere((t) => t.instructions == 'Send the weekly report').recurringEveryMs, 7 * 86400000);

    final viewerAgenda = await viewer.read(agendaControllerProvider.notifier).load();
    expect(viewerAgenda.events.length, 2);

    final weather = await admin.read(weatherControllerProvider.notifier).load();
    expect(weather!.location, 'Testville, Nowhere');
    expect(weather.tempC, 18);
    expect(weather.feelsLikeC, 16);
    expect(weather.description, 'Partly cloudy');
    expect(weather.windKmph, 11);
  }, skip: missing);

  test('exports every chat with its messages and never overwrites an earlier export', () async {
    final sink = MemoryExportSink();
    final exporter = await connectClient(server, server.adminKey, 'exporter', overrides: [
      exportSinkProvider.overrideWithValue(sink),
      dataClockProvider.overrideWithValue(() => DateTime.utc(2026, 12, 22, 12, 0, 0)),
    ]);
    final data = exporter.read(dataControllerProvider.notifier);
    final first = await data.exportChats();
    final second = await data.exportChats();
    expect(first, isNot(second));
    expect(sink.saved.map((e) => e.$1), ['jarvis-chats-2026-12-22T12-00-00.json', 'jarvis-chats-2026-12-22T12-00-00-1.json']);
    final json = jsonDecode(sink.saved.first.$2) as Map<String, dynamic>;
    final sessions = (json['sessions'] as List).cast<Map<String, dynamic>>();
    expect(sessions, isNotEmpty);
    final withImage = sessions.firstWhere((s) => s['sessionId'] == imageSessionId);
    final messages = (withImage['messages'] as List).cast<Map<String, dynamic>>();
    expect(messages.first['role'], 'user');
    expect(messages.any((m) => m['role'] == 'assistant' && (m['content'] as String).contains('I can see')), true);
    expect(messages.any((m) => (m['images'] as List?)?.isNotEmpty ?? false), true);
    expect(withImage['messageCount'], messages.length);
    expect(exporter.read(dataControllerProvider).work, isNull);
  }, skip: missing);
}

extension on XFile {
  XFile asMemory(String name, String mime, String text) => MemoryFile(Uint8List.fromList(utf8.encode(text)), name, mime);
}
