import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';

class GoogleStatusController extends Notifier<bool?> {
  StreamSubscription<ServerMessage>? _sub;

  @override
  bool? build() {
    _sub?.cancel();
    _sub = ref.read(connectionControllerProvider.notifier).messages.listen((msg) {
      if (msg is GoogleAccountStatusMessage) state = msg.connected;
    }, onError: (Object _) {});
    ref.onDispose(() => _sub?.cancel());
    return null;
  }
}

final googleStatusProvider = NotifierProvider<GoogleStatusController, bool?>(GoogleStatusController.new);
