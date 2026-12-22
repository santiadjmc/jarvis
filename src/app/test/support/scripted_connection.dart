import 'dart:async';
import 'dart:convert';

import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';

ServerMessage parseFrame(Map<String, dynamic> frame) => ServerMessage.fromRaw(jsonEncode(frame));

typedef FrameHandler = FutureOr<ServerMessage> Function(Map<String, dynamic> frame);

class ScriptedConnection extends ConnectionController {
  ScriptedConnection({
    ConnectionState? initial,
    this.handler,
    this.configHandler,
  }) : _initial = initial ??
            const ConnectionState(
              status: ConnectionStatus.connected,
              hasConnectedOnce: true,
              features: {'models'},
              autonomy: Autonomy.ask,
              autonomyReported: true,
              admin: true,
            );

  final ConnectionState _initial;
  FrameHandler? handler;
  FutureOr<Object?> Function(String key, Object? value)? configHandler;
  final requests = <Map<String, dynamic>>[];
  final sent = <Map<String, dynamic>>[];
  final chats = <Map<String, Object?>>[];
  final configSets = <(String, Object?)>[];
  final stream = StreamController<ServerMessage>.broadcast();

  @override
  ConnectionState build() => _initial;

  void emit(ConnectionState next) => state = next;

  void push(Map<String, dynamic> frame) => stream.add(parseFrame(frame));

  @override
  Stream<ServerMessage> get messages => stream.stream;

  @override
  Future<T> request<T extends ServerMessage>(Map<String, dynamic> frame, {Duration timeout = const Duration(seconds: 10)}) async {
    requests.add(frame);
    final h = handler;
    if (h == null) throw StateError('The server did not answer.');
    final reply = await h(frame);
    if (reply is! T) throw StateError('Unexpected reply ${reply.runtimeType}');
    return reply;
  }

  @override
  bool sendFrame(Map<String, dynamic> frame) {
    sent.add(frame);
    return true;
  }

  @override
  Future<Object?> setConfig(String key, Object? value, {Duration timeout = const Duration(seconds: 10)}) async {
    configSets.add((key, value));
    final h = configHandler;
    if (h == null) return value;
    return h(key, value);
  }

  @override
  Future<Object?> requestConfig(String key, {Duration timeout = const Duration(seconds: 10)}) async => null;

  @override
  void sendConfigGet(String key) {}

  @override
  void sendSpeak({required String text, String? requestId}) => sent.add({'type': 'speak', 'text': text});

  @override
  void sendCancel(String requestId) => sent.add({'type': 'cancel', 'requestId': requestId});

  @override
  bool sendChat({
    required String id,
    required String content,
    String? sessionId,
    String? model,
    List<AttachmentRef> attachments = const [],
    bool stream = true,
    bool voice = false,
  }) {
    chats.add({
      'id': id,
      'content': content,
      'model': model,
      'sessionId': sessionId,
      'attachments': [for (final a in attachments) a.toJson()],
    });
    return true;
  }
}

Map<String, dynamic> sessionJson(String id, String title, {int updatedAt = 1000, int count = 2, String preview = '', String? model}) => {
      'sessionId': id,
      'title': title,
      'createdAt': updatedAt - 500,
      'updatedAt': updatedAt,
      'messageCount': count,
      'preview': preview,
      'model': ?model,
    };

Map<String, dynamic> sessionsReply(String requestId, List<Map<String, dynamic>> sessions, {String? next}) => {
      'type': 'sessions_list_result',
      'id': 'r-$requestId',
      'requestId': requestId,
      'sessions': sessions,
      'nextCursor': ?next,
    };

Map<String, dynamic> historyReply(String requestId, String sessionId, List<Map<String, dynamic>> messages, {String? next, String? model}) => {
      'type': 'history_result',
      'id': 'r-$requestId',
      'requestId': requestId,
      'sessionId': sessionId,
      'messages': messages,
      'nextCursor': ?next,
      'model': ?model,
    };

Map<String, dynamic> historyMsg(int seq, String role, String content, {Map<String, dynamic> extra = const {}}) => {
      'seq': seq,
      'role': role,
      'content': content,
      'createdAt': 1700000000000 + seq * 1000,
      ...extra,
    };
