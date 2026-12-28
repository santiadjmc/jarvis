import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../services/ws/connection_controller.dart';
import 'critical_alerts.dart';

abstract class PushGateway {
  Future<bool> initialize();

  Future<String?> token();

  Stream<String> get tokenRefresh;
}

@pragma('vm:entry-point')
Future<void> jarvisPushBackgroundHandler(RemoteMessage message) async {
  await CriticalAlerts.showFromPush(message.data);
}

class FirebasePushGateway implements PushGateway {
  @override
  Future<bool> initialize() async {
    if (kIsWeb || !Platform.isAndroid) return false;
    try {
      await Firebase.initializeApp();
      FirebaseMessaging.onBackgroundMessage(jarvisPushBackgroundHandler);
      FirebaseMessaging.onMessage.listen((m) => unawaited(CriticalAlerts.showFromPush(m.data)));
      return true;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<String?> token() => FirebaseMessaging.instance.getToken();

  @override
  Stream<String> get tokenRefresh => FirebaseMessaging.instance.onTokenRefresh;
}

class PushState {
  const PushState({this.started = false, this.available = false, this.token, this.registered = false});

  final bool started;
  final bool available;
  final String? token;
  final bool registered;

  bool get disabled => started && !available;

  PushState copyWith({bool? started, bool? available, String? token, bool? registered}) => PushState(
        started: started ?? this.started,
        available: available ?? this.available,
        token: token ?? this.token,
        registered: registered ?? this.registered,
      );
}

final pushGatewayProvider = Provider<PushGateway>((ref) => FirebasePushGateway());

class PushController extends Notifier<PushState> {
  StreamSubscription<String>? _refresh;
  String? _sentToken;

  @override
  PushState build() {
    ref.onDispose(() => _refresh?.cancel());
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected) {
        _sentToken = null;
        _register();
      } else {
        _sentToken = null;
        if (state.registered) state = state.copyWith(registered: false);
      }
    });
    Future.microtask(start);
    return const PushState();
  }

  Future<void> start() async {
    final gateway = ref.read(pushGatewayProvider);
    final available = await gateway.initialize();
    if (!ref.mounted) return;
    if (!available) {
      state = state.copyWith(started: true, available: false);
      return;
    }
    String? token;
    try {
      token = await gateway.token();
    } catch (_) {
      token = null;
    }
    if (!ref.mounted) return;
    state = PushState(started: true, available: true, token: token);
    _refresh = gateway.tokenRefresh.listen((t) {
      state = state.copyWith(token: t);
      _register();
    }, onError: (Object _) {});
    _register();
  }

  void _register() {
    final token = state.token;
    if (!state.available || token == null || token.isEmpty) return;
    if (ref.read(connectionControllerProvider).status != ConnectionStatus.connected) return;
    if (_sentToken == token) return;
    final connection = ref.read(connectionControllerProvider.notifier);
    final sent = connection.sendFrame({
      'type': 'device_push_token',
      'id': connection.newRequestId(),
      'token': token,
      'provider': 'fcm',
    });
    if (sent) {
      _sentToken = token;
      state = state.copyWith(registered: true);
    }
  }
}

final pushControllerProvider = NotifierProvider<PushController, PushState>(PushController.new);
