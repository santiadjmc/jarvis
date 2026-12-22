import 'dart:convert';
import 'dart:io';

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart' hide ChatMessage;
import 'package:jarvis/chat/draft_controller.dart';
import 'package:jarvis/chat/vision_gate.dart';
import 'package:jarvis/models/models_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/attachments/attachment_picker.dart';
import 'package:jarvis/services/attachments/attachment_rules.dart';
import 'package:jarvis/services/attachments/attachment_service.dart';
import 'package:jarvis/services/attachments/share_intent_service.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/chat/attachment_widgets.dart';
import 'package:jarvis/ui/chat/composer.dart';
import 'package:jarvis/ui/models/model_picker.dart';

import 'support/attachment_fakes.dart';
import 'support/harness.dart';
import 'support/scripted_connection.dart';

const vision = ModelInfo(ref: 'claude/sonnet', provider: 'claude', model: 'sonnet', capabilities: ['chat', 'tools', 'vision']);
const blind = ModelInfo(ref: 'local/llama', provider: 'local', model: 'llama', capabilities: ['chat', 'tools']);

ServerMessage modelsHandler(Map<String, dynamic> f) {
  final id = f['id'] as String;
  switch (f['type']) {
    case 'models_providers':
      return ModelsProvidersResponse(requestId: id, providers: const []);
    case 'models_list':
      return ModelsListResponse(requestId: id, models: const [vision, blind]);
    case 'models_roles':
      return ModelsRolesResponse(requestId: id, roles: const RoleAssignments(fast: 'claude/sonnet', deep: 'claude/sonnet'));
  }
  throw StateError('unhandled ${f['type']}');
}

ProviderContainer makeContainer(ScriptedConnection conn, FakeTransport transport, {FakePicker? picker}) {
  final c = ProviderContainer(overrides: [
    connectionControllerProvider.overrideWith(() => conn),
    attachmentTransportProvider.overrideWithValue(transport),
    if (picker != null) attachmentPickerProvider.overrideWithValue(picker),
  ]);
  addTearDown(c.dispose);
  return c;
}

Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

Future<void> ioSettle(WidgetTester tester) async {
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump(const Duration(milliseconds: 100));
}

void main() {
  group('attachment rules', () {
    test('classifies images and text, rejects the rest', () {
      expect(classifyFile('image/png', 'a.png'), AttachmentKind.image);
      expect(classifyFile('image/svg+xml', 'a.svg'), isNull);
      expect(classifyFile('text/plain', 'a.txt'), AttachmentKind.text);
      expect(classifyFile('application/json', 'a.json'), AttachmentKind.text);
      expect(classifyFile('application/octet-stream', 'main.dart'), AttachmentKind.text);
      expect(classifyFile('application/octet-stream', 'archive.zip'), isNull);
      expect(classifyFile('application/pdf', 'a.pdf'), isNull);
    });

    test('guessMime prefers a real hint, then the extension', () {
      expect(guessMime('a.png', hint: 'image/png'), 'image/png');
      expect(guessMime('photo.JPG'), 'image/jpeg');
      expect(guessMime('notes.md', hint: 'application/octet-stream'), 'text/markdown');
      expect(guessMime('Makefile'), 'text/plain');
      expect(guessMime('blob.bin'), 'application/octet-stream');
    });

    test('sniffs image signatures and binary content', () {
      expect(sniffImage(fakePng()), 'image/png');
      expect(sniffImage(Uint8List.fromList([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
      expect(sniffImage(Uint8List.fromList(utf8.encode('GIF89a....'))), 'image/gif');
      expect(sniffImage(Uint8List.fromList([...utf8.encode('RIFF'), 0, 0, 0, 0, ...utf8.encode('WEBP')])), 'image/webp');
      expect(sniffImage(Uint8List.fromList([1, 2, 3])), isNull);
      expect(looksBinary(Uint8List.fromList([65, 0, 66])), true);
      expect(looksBinary(Uint8List.fromList(utf8.encode('plain'))), false);
    });

    test('size limits and counts', () {
      expect(precheckFile(name: 'a.png', mime: 'image/png', size: 5 * 1024 * 1024, existing: 0).isOk, true);
      final huge = precheckFile(name: 'a.png', mime: 'image/png', size: maxUploadBytes + 1, existing: 0);
      expect(huge.issue!.code, 'ATTACHMENT_TOO_LARGE');
      expect(huge.issue!.message, contains('20.0 MB'));
      final bigText = precheckFile(name: 'a.txt', mime: 'text/plain', size: maxTextBytes + 1, existing: 0);
      expect(bigText.issue!.message, contains('256 KB'));
      expect(precheckFile(name: 'a.txt', mime: 'text/plain', size: 0, existing: 0).issue!.message, contains('empty'));
      expect(precheckFile(name: 'a.png', mime: 'image/png', size: 5, existing: maxAttachments).issue!.code, 'TOO_MANY_ATTACHMENTS');
      expect(precheckFile(name: 'a.zip', mime: 'application/zip', size: 5, existing: 0).issue!.code, 'ATTACHMENT_UNSUPPORTED');
      expect(formatBytes(512), '512 B');
      expect(formatBytes(2048), '2.0 KB');
      expect(formatBytes(3 * 1024 * 1024), '3.0 MB');
    });

    test('content checks catch renamed files', () {
      expect(inspectBytes(AttachmentKind.image, 'a.png', Uint8List.fromList([1, 2, 3])).issue!.code, 'ATTACHMENT_UNSUPPORTED');
      expect(inspectBytes(AttachmentKind.text, 'a.txt', Uint8List.fromList([0, 1, 2])).issue!.message, contains('binary'));
      expect(inspectBytes(AttachmentKind.image, 'a.jpg', fakePng()).mime, 'image/png');
    });

    test('vision helpers', () {
      expect(lacksVision(const ['chat', 'tools']), true);
      expect(lacksVision(const ['chat', 'vision']), false);
      expect(lacksVision(const []), false);
      expect(visionBlockFor(hasImages: true, model: blind)!.code, 'MODEL_NO_VISION');
      expect(visionBlockFor(hasImages: false, model: blind), isNull);
      expect(visionBlockFor(hasImages: true, model: vision), isNull);
      expect(visionBlockFor(hasImages: true, model: null), isNull);
    });
  });

  group('HttpAttachmentTransport against a local HTTP server', () {
    late HttpServer server;
    late HttpAttachmentTransport transport;
    final seen = <({String method, String path, Map<String, String> headers, List<int> body})>[];
    var respond = (HttpRequest r) async {
      r.response.statusCode = 201;
      r.response.headers.contentType = ContentType.json;
      r.response.write(jsonEncode({'ref': 'abc_123', 'name': 'cat.png', 'mime': 'image/png', 'size': 12}));
    };

    setUp(() async {
      HttpOverrides.global = null;
      seen.clear();
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        final body = await request.fold<List<int>>([], (a, b) => a..addAll(b));
        seen.add((
          method: request.method,
          path: request.uri.path,
          headers: {
            'authorization': request.headers.value('authorization') ?? '',
            'content-type': request.headers.value('content-type') ?? '',
            'x-file-name': request.headers.value('x-file-name') ?? '',
          },
          body: body,
        ));
        await respond(request);
        await request.response.close();
      });
      transport = HttpAttachmentTransport(host: 'http://127.0.0.1:${server.port}/jarvis', apiKey: 'secret-key', allowInsecure: true);
    });

    tearDown(() => server.close(force: true));

    test('uploads raw bytes with bearer auth, content type and an encoded file name', () async {
      final uploaded = await transport.upload('my cat é.png', 'image/png', fakePng());
      expect(uploaded.ref, 'abc_123');
      expect(uploaded.size, 12);
      final request = seen.single;
      expect(request.method, 'POST');
      expect(request.path, '/jarvis/api/attachments');
      expect(request.headers['authorization'], 'Bearer secret-key');
      expect(request.headers['content-type'], 'image/png');
      expect(request.headers['x-file-name'], 'my%20cat%20%C3%A9.png');
      expect(request.body.length, fakePng().length);
    });

    test('maps the server error envelope to codes and messages', () async {
      respond = (r) async {
        r.response.statusCode = 413;
        r.response.headers.contentType = ContentType.json;
        r.response.write(jsonEncode({'error': {'code': 'ATTACHMENT_TOO_LARGE', 'message': 'The upload is over the 20 MB limit.'}}));
      };
      await expectLater(
        transport.upload('a.png', 'image/png', fakePng()),
        throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'ATTACHMENT_TOO_LARGE').having((e) => e.message, 'message', contains('20 MB'))),
      );
      respond = (r) async {
        r.response.statusCode = 403;
      };
      await expectLater(transport.upload('a.png', 'image/png', fakePng()), throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'INVALID_KEY')));
      respond = (r) async {
        r.response.statusCode = 201;
        r.response.write('not json');
      };
      await expectLater(transport.upload('a.png', 'image/png', fakePng()), throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'MALFORMED')));
    });

    test('downloads by reference and reports a missing attachment', () async {
      respond = (r) async {
        r.response.statusCode = 200;
        r.response.add([1, 2, 3, 4]);
      };
      expect(await transport.fetch('abc_123'), [1, 2, 3, 4]);
      expect(seen.last.method, 'GET');
      expect(seen.last.path, '/jarvis/api/attachments/abc_123');
      expect(seen.last.headers['authorization'], 'Bearer secret-key');
      respond = (r) async {
        r.response.statusCode = 404;
        r.response.write(jsonEncode({'error': {'code': 'ATTACHMENT_NOT_FOUND', 'message': 'No such attachment.'}}));
      };
      await expectLater(transport.fetch('gone'), throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'ATTACHMENT_NOT_FOUND')));
      await expectLater(transport.fetch('../etc/passwd'), throwsA(isA<AttachmentException>()));
    });

    test('an unreachable server is a network error', () async {
      final dead = HttpAttachmentTransport(host: 'http://127.0.0.1:1', apiKey: 'k', allowInsecure: true, timeout: const Duration(seconds: 2));
      await expectLater(dead.upload('a.png', 'image/png', fakePng()), throwsA(isA<AttachmentException>().having((e) => e.code, 'code', 'NETWORK')));
    });
  });

  group('DraftController', () {
    test('picked images and text files upload and become ready', () async {
      final transport = FakeTransport();
      final c = makeContainer(ScriptedConnection(), transport);
      final draft = c.read(draftControllerProvider.notifier);
      await draft.addFiles([imageFile('cat.png'), textFile('notes.txt', 'hello')]);
      await settle();
      final s = c.read(draftControllerProvider);
      expect(s.attachments.length, 2);
      expect(s.ready.map((a) => a.name), ['cat.png', 'notes.txt']);
      expect(s.ready.first.isImage, true);
      expect(s.hasImages, true);
      expect(transport.uploads.map((u) => u.mime), ['image/png', 'text/plain']);
      expect(s.uploading, false);
    });

    test('a slow upload shows as uploading until it finishes', () async {
      final transport = FakeTransport(hold: true);
      final c = makeContainer(ScriptedConnection(), transport);
      final draft = c.read(draftControllerProvider.notifier);
      await draft.addFiles([imageFile('cat.png')]);
      expect(c.read(draftControllerProvider).uploading, true);
      expect(c.read(draftControllerProvider).ready, isEmpty);
      transport.release();
      await settle();
      expect(c.read(draftControllerProvider).uploading, false);
      expect(c.read(draftControllerProvider).ready.length, 1);
    });

    test('rejects unsupported, oversized, empty and mislabelled files with a clear notice', () async {
      final transport = FakeTransport();
      final c = makeContainer(ScriptedConnection(), transport);
      final draft = c.read(draftControllerProvider.notifier);
      await draft.addFiles([fileOf('a.zip', Uint8List.fromList([1, 2]), mime: 'application/zip')]);
      expect(c.read(draftControllerProvider).notice!.code, 'ATTACHMENT_UNSUPPORTED');
      await draft.addFiles([MemoryFile(Uint8List(maxUploadBytes + 1), 'big.png', 'image/png')]);
      expect(c.read(draftControllerProvider).notice!.code, 'ATTACHMENT_TOO_LARGE');
      await draft.addFiles([fileOf('fake.png', Uint8List.fromList([1, 2, 3, 4]), mime: 'image/png')]);
      expect(c.read(draftControllerProvider).notice!.message, contains('not a valid'));
      await draft.addFiles([fileOf('data.txt', Uint8List.fromList([0, 1, 2, 3]), mime: 'text/plain')]);
      expect(c.read(draftControllerProvider).notice!.message, contains('binary'));
      expect(c.read(draftControllerProvider).attachments, isEmpty);
      expect(transport.uploads, isEmpty);
    });

    test('stops at the attachment limit', () async {
      final c = makeContainer(ScriptedConnection(), FakeTransport());
      final draft = c.read(draftControllerProvider.notifier);
      await draft.addFiles([for (var i = 0; i < maxAttachments + 1; i++) imageFile('p$i.png')]);
      expect(c.read(draftControllerProvider).attachments.length, maxAttachments);
      expect(c.read(draftControllerProvider).notice!.code, 'TOO_MANY_ATTACHMENTS');
    });

    test('an upload failure keeps the file, shows the server reason, and can be retried or removed', () async {
      final transport = FakeTransport()..uploadError = const AttachmentException('ATTACHMENT_TOO_LARGE', 'The upload is over the 20 MB limit.');
      final c = makeContainer(ScriptedConnection(), transport);
      final draft = c.read(draftControllerProvider.notifier);
      await draft.addFiles([imageFile('cat.png')]);
      await settle();
      var s = c.read(draftControllerProvider);
      expect(s.attachments.single.status, DraftStatus.error);
      expect(s.attachments.single.error, contains('20 MB'));
      expect(s.hasFailed, true);
      expect(s.ready, isEmpty);
      transport.uploadError = null;
      draft.retry(s.attachments.single.id);
      expect(c.read(draftControllerProvider).uploading, true);
      await settle();
      s = c.read(draftControllerProvider);
      expect(s.attachments.single.status, DraftStatus.ready);
      draft.remove(s.attachments.single.id);
      expect(c.read(draftControllerProvider).attachments, isEmpty);
    });

    test('removing an attachment while it uploads drops its result', () async {
      final transport = FakeTransport(hold: true);
      final c = makeContainer(ScriptedConnection(), transport);
      final draft = c.read(draftControllerProvider.notifier);
      await draft.addFiles([imageFile('cat.png')]);
      draft.remove(c.read(draftControllerProvider).attachments.single.id);
      transport.release();
      await settle();
      expect(c.read(draftControllerProvider).attachments, isEmpty);
    });

    test('share intent payloads parse into text and files', () {
      expect(ShareIntentService.parse({'text': '  ', 'files': []}), isNull);
      final shared = ShareIntentService.parse({
        'text': 'look at this',
        'files': [
          {'path': '/cache/shared/a.png', 'name': 'a.png', 'mime': 'image/png'},
          {'name': 'broken'},
        ],
      })!;
      expect(shared.text, 'look at this');
      expect(shared.files.single.name, 'a.png');
      expect(shared.files.single.mime, 'image/png');
    });
  });

  group('sending with attachments', () {
    test('an image-only message goes out with refs and no text, then the draft is cleared', () async {
      final conn = ScriptedConnection();
      final transport = FakeTransport();
      final c = makeContainer(conn, transport);
      await c.read(draftControllerProvider.notifier).addFiles([imageFile('cat.png')]);
      await settle();
      final chat = c.read(chatControllerProvider.notifier);
      expect(await chat.send(''), true);
      final sent = conn.chats.single;
      expect(sent['content'], '');
      expect(sent['attachments'], [
        {'name': 'cat.png', 'mime': 'image/png', 'ref': 'ref1'},
      ]);
      final message = c.read(chatControllerProvider).messages.single;
      expect(message.role, MessageRole.user);
      expect(message.attachments.single.isImage, true);
      expect(c.read(draftControllerProvider).attachments, isEmpty);
    });

    test('text and files together; empty text without attachments is still refused', () async {
      final conn = ScriptedConnection();
      final c = makeContainer(conn, FakeTransport());
      final chat = c.read(chatControllerProvider.notifier);
      expect(await chat.send('   '), false);
      await c.read(draftControllerProvider.notifier).addFiles([textFile('todo.md', '- a')]);
      await settle();
      expect(await chat.send('summarise this'), true);
      expect(conn.chats.single['content'], 'summarise this');
      expect((conn.chats.single['attachments'] as List).single['name'], 'todo.md');
    });

    test('sending waits for uploads and refuses when one is still running', () async {
      final conn = ScriptedConnection();
      final transport = FakeTransport(hold: true);
      final c = makeContainer(conn, transport);
      await c.read(draftControllerProvider.notifier).addFiles([imageFile('cat.png')]);
      final chat = c.read(chatControllerProvider.notifier);
      expect(await chat.send('hi'), false);
      expect(c.read(chatControllerProvider).pendingError, contains('uploading'));
      expect(conn.chats, isEmpty);
    });

    test('a failed upload is not sent along with the message', () async {
      final conn = ScriptedConnection();
      final transport = FakeTransport()..uploadError = const AttachmentException('NETWORK', 'offline');
      final c = makeContainer(conn, transport);
      await c.read(draftControllerProvider.notifier).addFiles([imageFile('cat.png')]);
      await settle();
      final chat = c.read(chatControllerProvider.notifier);
      expect(await chat.send(''), false);
      expect(await chat.send('hello'), true);
      expect(conn.chats.single['attachments'], isEmpty);
      expect(c.read(draftControllerProvider).attachments.single.status, DraftStatus.error);
    });

    test('images are refused for a model without vision; text files are not', () async {
      final conn = ScriptedConnection(handler: modelsHandler);
      final c = makeContainer(conn, FakeTransport());
      await c.read(modelsControllerProvider.notifier).refresh();
      final chat = c.read(chatControllerProvider.notifier);
      chat.setModel('local/llama');
      await c.read(draftControllerProvider.notifier).addFiles([imageFile('cat.png')]);
      await settle();
      expect(c.read(visionBlockProvider)!.message, contains('cannot read images'));
      expect(await chat.send('what is this'), false);
      expect(c.read(chatControllerProvider).pendingError, contains('llama'));
      expect(conn.chats, isEmpty);
      chat.setModel('claude/sonnet');
      expect(c.read(visionBlockProvider), isNull);
      expect(await chat.send('what is this'), true);
      expect(conn.chats.single['model'], 'claude/sonnet');
      await c.read(draftControllerProvider.notifier).addFiles([textFile('a.txt', 'x')]);
      await settle();
      chat.cancel();
      chat.setModel('local/llama');
      expect(c.read(visionBlockProvider), isNull);
      expect(await chat.send('read it'), true);
    });

    test('retry re-sends the attachments of the failed message', () async {
      final conn = ScriptedConnection();
      final c = makeContainer(conn, FakeTransport());
      await c.read(draftControllerProvider.notifier).addFiles([imageFile('cat.png')]);
      await settle();
      final chat = c.read(chatControllerProvider.notifier);
      await chat.send('look');
      chat.cancel();
      expect(await chat.retryLast(), true);
      expect(conn.chats.length, 2);
      expect((conn.chats.last['attachments'] as List).single['ref'], 'ref1');
    });
  });

  group('composer', () {
    Future<(ProviderContainer, ScriptedConnection, FakeTransport, FakePicker)> pumpComposer(WidgetTester tester, {ScriptedConnection? conn}) async {
      setSurface(tester, const Size(412, 880));
      final connection = conn ?? ScriptedConnection(handler: modelsHandler);
      final transport = FakeTransport();
      final picker = FakePicker();
      await tester.pumpWidget(harnessApp(
        const Scaffold(body: Align(alignment: Alignment.bottomCenter, child: Composer())),
        [
          connectionControllerProvider.overrideWith(() => connection),
          attachmentTransportProvider.overrideWithValue(transport),
          attachmentPickerProvider.overrideWithValue(picker),
        ],
      ));
      await tester.pump(const Duration(milliseconds: 100));
      final container = ProviderScope.containerOf(tester.element(find.byType(Composer)));
      return (container, connection, transport, picker);
    }

    testWidgets('attaching from the gallery shows a removable chip and enables image-only send', (tester) async {
      final (container, conn, transport, picker) = await pumpComposer(tester);
      picker.galleryResult = [imageFile('beach.png')];
      expect(tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward)).onPressed, isNull);
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-gallery')));
      await ioSettle(tester);
      expect(picker.calls, ['gallery']);
      expect(find.byKey(const ValueKey('draft-attachments')), findsOneWidget);
      expect(find.byKey(const ValueKey('draft-att-1')), findsOneWidget);
      expect(tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward)).onPressed, isNotNull);
      await tester.tap(find.widgetWithIcon(IconButton, Icons.arrow_upward));
      await ioSettle(tester);
      expect(conn.chats.single['content'], '');
      expect((conn.chats.single['attachments'] as List).single['name'], 'beach.png');
      expect(find.byKey(const ValueKey('draft-att-1')), findsNothing);
      expect(transport.uploads.length, 1);
      expect(container.read(draftControllerProvider).attachments, isEmpty);
      await tester.pump(const Duration(seconds: 1));
    });

    testWidgets('camera and file sources call the right picker', (tester) async {
      final (_, _, _, picker) = await pumpComposer(tester);
      picker.cameraResult = [imageFile('shot.png')];
      picker.filesResult = [textFile('log.txt', 'line')];
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-camera')));
      await ioSettle(tester);
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-files')));
      await ioSettle(tester);
      expect(picker.calls, ['camera', 'files']);
      expect(find.byKey(const ValueKey('draft-att-1')), findsOneWidget);
      expect(find.byKey(const ValueKey('draft-att-2')), findsOneWidget);
      expect(find.text('log.txt'), findsOneWidget);
    });

    testWidgets('the remove button drops a chip', (tester) async {
      final (_, _, _, picker) = await pumpComposer(tester);
      picker.filesResult = [textFile('a.txt', 'x')];
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-files')));
      await ioSettle(tester);
      expect(find.text('a.txt'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('remove-att-1')));
      await tester.pump();
      expect(find.text('a.txt'), findsNothing);
    });

    testWidgets('upload errors show on the chip with a retry; rejected files show a dismissible notice', (tester) async {
      final (container, _, transport, picker) = await pumpComposer(tester);
      transport.uploadError = const AttachmentException('NETWORK', 'Could not reach the server');
      picker.galleryResult = [imageFile('beach.png')];
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-gallery')));
      await ioSettle(tester);
      expect(find.byKey(const ValueKey('retry-att-1')), findsOneWidget);
      expect(tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward)).onPressed, isNull);
      transport.uploadError = null;
      await tester.tap(find.byKey(const ValueKey('retry-att-1')));
      await ioSettle(tester);
      expect(find.byKey(const ValueKey('retry-att-1')), findsNothing);
      expect(tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward)).onPressed, isNotNull);
      picker.filesResult = [fileOf('a.zip', Uint8List.fromList([1]), mime: 'application/zip')];
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-files')));
      await ioSettle(tester);
      expect(find.byKey(const ValueKey('attachment-notice')), findsOneWidget);
      expect(find.textContaining('cannot be attached'), findsOneWidget);
      await tester.tap(find.byTooltip('Dismiss'));
      await tester.pump();
      expect(find.byKey(const ValueKey('attachment-notice')), findsNothing);
      expect(container.read(draftControllerProvider).attachments.length, 1);
    });

    testWidgets('picker failures are explained without a crash', (tester) async {
      final (_, _, _, picker) = await pumpComposer(tester);
      picker.error = PlatformException(code: 'camera_access_denied');
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-camera')));
      await ioSettle(tester);
      expect(find.textContaining('Camera access was denied'), findsOneWidget);
    });

    testWidgets('an image with a text-only model blocks sending and says why', (tester) async {
      final (container, conn, _, picker) = await pumpComposer(tester);
      await container.read(modelsControllerProvider.notifier).refresh();
      container.read(chatControllerProvider.notifier).setModel('local/llama');
      picker.galleryResult = [imageFile('beach.png')];
      await tester.tap(find.byKey(const ValueKey('attach-button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('attach-gallery')));
      await ioSettle(tester);
      expect(find.byKey(const ValueKey('vision-notice')), findsOneWidget);
      expect(tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward)).onPressed, isNull);
      container.read(chatControllerProvider.notifier).setModel('claude/sonnet');
      await tester.pump();
      expect(find.byKey(const ValueKey('vision-notice')), findsNothing);
      expect(tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.arrow_upward)).onPressed, isNotNull);
      expect(conn.chats, isEmpty);
      await tester.pump(const Duration(seconds: 1));
    });
  });

  group('model picker vision gating', () {
    testWidgets('models without vision are greyed out and cannot be chosen when an image is attached', (tester) async {
      setSurface(tester, const Size(412, 880));
      final conn = ScriptedConnection(handler: modelsHandler);
      await tester.pumpWidget(harnessApp(
        Builder(
          builder: (context) => Scaffold(
            body: Center(
              child: ElevatedButton(
                onPressed: () => showModelPicker(context, current: null, requireVision: true),
                child: const Text('open'),
              ),
            ),
          ),
        ),
        [connectionControllerProvider.overrideWith(() => conn)],
      ));
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.text('No image support'), findsOneWidget);
      final blindTile = tester.widget<ListTile>(find.descendant(of: find.byKey(const ValueKey('model-local/llama')), matching: find.byType(ListTile)));
      expect(blindTile.enabled, false);
      final visionTile = tester.widget<ListTile>(find.descendant(of: find.byKey(const ValueKey('model-claude/sonnet')), matching: find.byType(ListTile)));
      expect(visionTile.enabled, true);
      await tester.tap(find.byKey(const ValueKey('model-local/llama')));
      await tester.pumpAndSettle();
      expect(find.text('No image support'), findsOneWidget);
    });
  });

  group('attachments in the conversation', () {
    Future<void> pumpBubble(WidgetTester tester, FakeTransport transport, List<MessageAttachment> attachments, {String content = ''}) async {
      setSurface(tester, const Size(412, 880));
      await tester.pumpWidget(harnessApp(
        Scaffold(
          body: ListView(children: [
            MessageAttachments(attachments: attachments),
            if (content.isNotEmpty) Text(content),
          ]),
        ),
        [attachmentTransportProvider.overrideWithValue(transport)],
      ));
    }

    testWidgets('history images load through the authenticated transport and open full screen', (tester) async {
      final png = await renderPng(tester, 120, 90, const [Color(0xFF2E7E88), Color(0xFF5EE6F2)]);
      final transport = FakeTransport()..store['img1'] = png;
      await pumpBubble(tester, transport, const [MessageAttachment(ref: 'img1', name: 'beach.png', mime: 'image/png', kind: AttachmentKind.image)]);
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
      expect(transport.fetched, ['img1']);
      expect(find.byKey(const ValueKey('image-img1')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('image-img1')));
      await tester.pumpAndSettle();
      expect(find.byType(InteractiveViewer), findsOneWidget);
      expect(find.byTooltip('Save to device'), findsOneWidget);
    });

    testWidgets('an expired or missing image falls back to a placeholder', (tester) async {
      final transport = FakeTransport();
      await pumpBubble(tester, transport, const [MessageAttachment(ref: 'gone', name: 'old.png', mime: 'image/png', kind: AttachmentKind.image)]);
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pump();
      expect(find.byKey(const ValueKey('image-failed-gone')), findsOneWidget);
      expect(find.text('Image unavailable'), findsOneWidget);
    });

    testWidgets('text files open in a viewer from inline content, and from the server when not inline', (tester) async {
      final transport = FakeTransport()..store['txt1'] = Uint8List.fromList(utf8.encode('from the server'));
      await pumpBubble(tester, transport, const [
        MessageAttachment(ref: 'inline-1-0', name: 'notes.txt', mime: 'text/plain', kind: AttachmentKind.text, size: 11, inlineText: 'hello world'),
        MessageAttachment(ref: 'txt1', name: 'remote.txt', mime: 'text/plain', kind: AttachmentKind.text, size: 15),
      ]);
      await tester.tap(find.byKey(const ValueKey('file-inline-1-0')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('file-text')), findsOneWidget);
      expect(find.text('hello world'), findsOneWidget);
      expect(transport.fetched, isEmpty);
      await tester.tapAt(const Offset(10, 10));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('file-txt1')));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pumpAndSettle();
      expect(find.text('from the server'), findsOneWidget);
      expect(transport.fetched, ['txt1']);
      expect(find.byKey(const ValueKey('file-copy')), findsOneWidget);
      expect(find.byKey(const ValueKey('file-save')), findsOneWidget);
    });

    testWidgets('a text file that cannot be fetched shows the reason', (tester) async {
      final transport = FakeTransport()..fetchError = const AttachmentException('NETWORK', 'Could not reach the server');
      await pumpBubble(tester, transport, const [MessageAttachment(ref: 'txt9', name: 'x.txt', mime: 'text/plain', kind: AttachmentKind.text)]);
      await tester.tap(find.byKey(const ValueKey('file-txt9')));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('file-error')), findsOneWidget);
    });
  });
}
