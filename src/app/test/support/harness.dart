import 'dart:io';
import 'dart:ui' as ui;

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/core/app_info.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/ui/theme/jarvis_theme.dart';

/// Chat controller with a fixed state and no networking or disk access.
class FakeChat extends ChatController {
  FakeChat(this.initial);
  final ChatState initial;
  final List<String> sent = [];
  int retries = 0;

  @override
  ChatState build() => initial;

  @override
  Future<bool> retryLast({String? model}) async {
    retries++;
    return true;
  }

  @override
  Future<bool> send(String text, {String? model, bool voice = false, bool fromVoice = false}) async {
    sent.add(text);
    return true;
  }
}

class FakeConnection extends ConnectionController {
  FakeConnection(this.initial);
  final ConnectionState initial;

  @override
  ConnectionState build() => initial;
}

List<Override> fakeOverrides({
  required ChatState chat,
  ConnectionState connection = const ConnectionState(status: ConnectionStatus.connected, latencyMs: 42, hasConnectedOnce: true),
  FakeChat? chatFake,
}) =>
    [
      chatControllerProvider.overrideWith(() => chatFake ?? FakeChat(chat)),
      connectionControllerProvider.overrideWith(() => FakeConnection(connection)),
    ];

Future<void> loadAppFonts() async {
  Future<void> load(String family, List<String> files) async {
    final loader = FontLoader(family);
    for (final f in files) {
      loader.addFont(Future.value(ByteData.sublistView(File('assets/fonts/$f').readAsBytesSync())));
    }
    await loader.load();
  }

  await load('Space Grotesk', ['SpaceGrotesk-Variable.ttf']);
  await load('IBM Plex Mono', ['IBMPlexMono-Regular.ttf', 'IBMPlexMono-Medium.ttf', 'IBMPlexMono-SemiBold.ttf']);
  // Icons
  final icons = FontLoader('MaterialIcons');
  final matIcons = File('/opt/flutter/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf');
  if (matIcons.existsSync()) {
    icons.addFont(Future.value(ByteData.sublistView(matIcons.readAsBytesSync())));
    await icons.load();
  }
}

Widget harnessApp(Widget home, List<Override> overrides, {double textScale = 1.0, Key? boundaryKey, String? serverVersion, bool disableAnimations = false}) {
  return ProviderScope(
    overrides: [
      serverInfoFetcherProvider.overrideWithValue((_) async => serverVersion),
      appVersionProvider.overrideWithValue(const AsyncData(AppVersion(name: '1.1.0', build: '2'))),
      ...overrides,
    ],
    child: MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: buildJarvisTheme(),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(textScale), disableAnimations: disableAnimations),
        child: RepaintBoundary(key: boundaryKey, child: child!),
      ),
      home: home,
    ),
  );
}

Future<void> savePng(WidgetTester tester, Key boundaryKey, String path) async {
  await tester.runAsync(() async {
    final boundary = tester.renderObject<RenderRepaintBoundary>(find.byKey(boundaryKey));
    final image = await boundary.toImage(pixelRatio: 1.5);
    final data = await image.toByteData(format: ui.ImageByteFormat.png);
    File(path)
      ..createSync(recursive: true)
      ..writeAsBytesSync(data!.buffer.asUint8List());
  });
}

void setSurface(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
}
