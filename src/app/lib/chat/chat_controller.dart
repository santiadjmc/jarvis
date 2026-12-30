import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:uuid/uuid.dart';

import '../protocol/jarvis_protocol.dart';
import '../services/ws/connection_controller.dart';
import '../services/device_tools/device_tool_executor.dart';
import '../services/voice/tts_controller.dart';
import '../services/voice/voice_controller.dart';
import '../core/app_config.dart';
import '../models/models_controller.dart';
import '../services/attachments/attachment_rules.dart';
import '../control/control_controller.dart';
import '../subagents/subagent_controller.dart';
import 'draft_controller.dart';
import 'vision_gate.dart';

const proactiveSessionId = 'jarvis-proactive';
const historyPageSize = 40;

enum MessageRole { user, assistant, error }

enum ToolStepStatus { running, awaitingApproval, done, denied, failed }

class ToolStep {
  const ToolStep({
    required this.callId,
    required this.name,
    required this.params,
    this.requiresApproval = false,
    this.status = ToolStepStatus.running,
    this.error,
    this.result,
    this.executor,
  });

  final String callId;
  final String name;
  final Map<String, dynamic> params;
  final bool requiresApproval;
  final ToolStepStatus status;
  final String? error;
  final String? result;
  final String? executor;

  bool get isDeviceTool => executor == 'device';

  ToolStep copyWith({
    ToolStepStatus? status,
    String? error,
    String? result,
  }) {
    return ToolStep(
      callId: callId,
      name: name,
      params: params,
      requiresApproval: requiresApproval,
      status: status ?? this.status,
      error: error ?? this.error,
      result: result ?? this.result,
      executor: executor,
    );
  }

  /// Used for session.json. Device tool params/results/errors (contacts,
  /// location, SMS text, clipboard, screen dumps, shell output, phone numbers
  /// echoed in error messages) are not persisted.
  Map<String, dynamic> toJson() => {
        'callId': callId,
        'name': name,
        'params': isDeviceTool ? const <String, dynamic>{} : params,
        'requiresApproval': requiresApproval,
        'status': status.name,
        if (error != null) 'error': isDeviceTool ? 'Failed' : error,
        if (result != null && !isDeviceTool) 'result': result,
        if (executor != null) 'executor': executor,
      };

  factory ToolStep.fromJson(Map<String, dynamic> json) => ToolStep(
        callId: json['callId'] as String,
        name: json['name'] as String,
        params: (json['params'] as Map<String, dynamic>? ?? const {}),
        requiresApproval: json['requiresApproval'] as bool? ?? false,
        status: ToolStepStatus.values.firstWhere(
          (s) => s.name == json['status'],
          orElse: () => ToolStepStatus.done,
        ),
        error: json['error'] as String?,
        result: json['result'] as String?,
        executor: json['executor'] as String?,
      );
}

class MessageAttachment {
  const MessageAttachment({required this.ref, required this.name, required this.mime, required this.kind, this.size, this.inlineText});

  final String ref;
  final String name;
  final String mime;
  final AttachmentKind kind;
  final int? size;
  final String? inlineText;

  bool get isImage => kind == AttachmentKind.image;
}

class ChatMessage {
  ChatMessage({
    required this.id,
    required this.role,
    this.content = '',
    this.attachments = const [],
    this.restored = false,
    this.seq,
    this.thinking = '',
    this.complete = false,
    this.model,
    this.status,
    this.errorMessage,
    this.tools = const [],
    this.proactive = false,
    this.subagent = false,
    this.subagentRunId,
    DateTime? createdAt,
  }) : createdAt = createdAt ?? DateTime.now();

  final String id;
  final MessageRole role;
  final String content;
  final List<MessageAttachment> attachments;
  final bool restored;
  final int? seq;
  final String thinking;
  final bool complete;
  final String? model;
  final ChatStatus? status;
  final String? errorMessage;
  final List<ToolStep> tools;
  final bool proactive;
  final bool subagent;

  final String? subagentRunId;

  /// When the message was created locally (used for timestamps / grouping).
  final DateTime createdAt;

  ChatMessage copyWith({
    String? content,
    String? thinking,
    bool? complete,
    String? model,
    ChatStatus? status,
    String? errorMessage,
    List<ToolStep>? tools,
    bool? proactive,
    bool? subagent,
    bool clearStatus = false,
  }) {
    return ChatMessage(
      id: id,
      role: role,
      content: content ?? this.content,
      attachments: attachments,
      restored: restored,
      seq: seq,
      thinking: thinking ?? this.thinking,
      complete: complete ?? this.complete,
      model: model ?? this.model,
      status: clearStatus ? null : (status ?? this.status),
      errorMessage: errorMessage ?? this.errorMessage,
      tools: tools ?? this.tools,
      proactive: proactive ?? this.proactive,
      subagent: subagent ?? this.subagent,
      subagentRunId: subagentRunId,
      createdAt: createdAt,
    );
  }

  ChatMessage asCompleteWith(String finalContent, {String? finalModel}) {
    return copyWith(
      content: finalContent,
      thinking: thinking,
      complete: true,
      model: finalModel ?? model,
      clearStatus: true,
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'role': role.name,
        'content': content,
        'thinking': thinking,
        'complete': complete,
        if (model != null) 'model': model,
        if (status != null) 'status': status!.name,
        if (errorMessage != null) 'errorMessage': errorMessage,
        'tools': tools.map((t) => t.toJson()).toList(),
        'proactive': proactive,
        'subagent': subagent,
        'createdAt': createdAt.toIso8601String(),
      };

  factory ChatMessage.fromJson(Map<String, dynamic> json) => ChatMessage(
        id: json['id'] as String,
        role: MessageRole.values.asNameMap()[json['role']] ??
            (throw FormatException('Unknown message role: ${json['role']}')),
        content: json['content'] as String? ?? '',
        thinking: json['thinking'] as String? ?? '',
        complete: json['complete'] as bool? ?? true,
        model: json['model'] as String?,
        status: json['status'] is String ? ChatStatus.values.asNameMap()[json['status']] : null,
        errorMessage: json['errorMessage'] as String?,
        tools: (json['tools'] as List<dynamic>? ?? [])
            .map((t) => ToolStep.fromJson(t as Map<String, dynamic>))
            .toList(),
        proactive: json['proactive'] as bool? ?? false,
        subagent: json['subagent'] as bool? ?? false,
        restored: true,
        createdAt: json['createdAt'] is String ? DateTime.tryParse(json['createdAt'] as String) : null,
      );
}

class ChatState {
  const ChatState({
    this.messages = const [],
    this.sessionId,
    this.online = false,
    this.pendingError,
    this.continuousVoice = false,
    this.model,
    this.loadingHistory = false,
    this.loadingOlder = false,
    this.hasOlder = false,
    this.historyLoaded = false,
    this.historyError,
  });

  final String? model;
  final bool loadingHistory;
  final bool loadingOlder;
  final bool hasOlder;
  final bool historyLoaded;
  final String? historyError;
  final List<ChatMessage> messages;
  final String? sessionId;
  final bool online;
  final String? pendingError;
  final bool continuousVoice;

  bool get isProactiveChat => sessionId == proactiveSessionId;

  ChatState copyWith({
    List<ChatMessage>? messages,
    String? sessionId,
    bool? online,
    String? pendingError,
    bool? continuousVoice,
    String? model,
    bool? loadingHistory,
    bool? loadingOlder,
    bool? hasOlder,
    bool? historyLoaded,
    String? historyError,
    bool clearModel = false,
    bool clearError = false,
    bool clearHistoryError = false,
  }) {
    return ChatState(
      model: clearModel ? null : (model ?? this.model),
      messages: messages ?? this.messages,
      sessionId: sessionId ?? this.sessionId,
      online: online ?? this.online,
      pendingError: clearError ? null : (pendingError ?? this.pendingError),
      continuousVoice: continuousVoice ?? this.continuousVoice,
      loadingHistory: loadingHistory ?? this.loadingHistory,
      loadingOlder: loadingOlder ?? this.loadingOlder,
      hasOlder: hasOlder ?? this.hasOlder,
      historyLoaded: historyLoaded ?? this.historyLoaded,
      historyError: clearHistoryError ? null : (historyError ?? this.historyError),
    );
  }
}

class ChatController extends Notifier<ChatState> {
  final _uuid = const Uuid();
  String? _activeRequestId;
  String? _sessionId;
  String? _model;
  bool _subscribed = false;
  StreamSubscription<ServerMessage>? _messagesSub;
  bool _loadStarted = false;
  Timer? _persistTimer;
  File? _storeFile;
  List<ChatMessage> _messages = [];
  final Map<String, String> _callToMessage = {};
  final Map<String, ({String? sessionId, String? risk})> _callMeta = {};
  final Set<String> _runningCalls = {};
  final Set<String> _speakRequestIds = {};
  String? _voiceOriginatedRequestId;
  Timer? _relistenFallback;
  bool _ttsHooked = false;
  String? _historyCursor;
  final Set<String> _ignoredRequests = {};
  final Set<String> _ownRequests = {};

  @override
  ChatState build() {
    // Read, don't watch: watching rebuilt (and reset) this notifier on every
    // connection state change, including each pong. `online` is kept current
    // by the ref.listen in _initListener.
    final connection = ref.read(connectionControllerProvider);
    final online = connection.status == ConnectionStatus.connected;
    _sessionId ??= _uuid.v4();
    _initListener();
    if (!_loadStarted) {
      _loadStarted = true;
      unawaited(_loadSession());
      if (online) scheduleMicrotask(syncHistory);
    }
    return ChatState(online: online, sessionId: _sessionId, messages: _messages, model: _model);
  }

  Future<File?> _getStoreFile() async {
    if (_storeFile != null) return _storeFile;
    final dir = await getApplicationSupportDirectory();
    _storeFile = File(p.join(dir.path, 'session.json'));
    return _storeFile;
  }

  Future<void> _loadSession() async {
    try {
      final file = await _getStoreFile();
      if (file == null || !await file.exists()) return;
      final raw = await file.readAsString();
      if (raw.trim().isEmpty) return;
      final decoded = jsonDecode(raw) as Map<String, dynamic>;
      final loadedId = decoded['sessionId'] as String?;
      // Skip individual bad entries instead of discarding the whole history.
      final loaded = <ChatMessage>[];
      for (final m in decoded['messages'] as List<dynamic>? ?? const []) {
        try {
          loaded.add(ChatMessage.fromJson(m as Map<String, dynamic>));
        } catch (e) {
          debugPrint('Jarvis: skipping unreadable history entry: $e');
        }
      }
      // Rewrite the file in its current redacted form, so details saved by
      // older versions don't stay on disk until the next reply.
      _schedulePersist();
      if (loaded.isEmpty) return;
      // If the user already sent something under a fresh session id before
      // the file was read, the server has no context for the old history:
      // keep the sessions apart instead of showing them as one conversation.
      final userAlreadySent = _messages.any((m) => m.role == MessageRole.user);
      if (userAlreadySent && loadedId != _sessionId) return;
      if (loadedId != null) _sessionId = loadedId;
      final loadedModel = decoded['model'];
      if (loadedModel is String && loadedModel.isNotEmpty && _model == null) _model = loadedModel;
      // Frames may have arrived while the file was read: merge history in
      // front of them instead of replacing them.
      final liveIds = _messages.map((m) => m.id).toSet();
      _messages = [...loaded.where((m) => !liveIds.contains(m.id)), ..._messages];
      for (final m in loaded) {
        for (final t in m.tools) {
          _callToMessage.putIfAbsent(t.callId, () => m.id);
        }
      }
      state = state.copyWith(messages: _messages, sessionId: _sessionId, model: _model);
    } catch (e) {
      stderr.writeln('Failed to load session: $e');
    }
  }

  void _schedulePersist() {
    _persistTimer?.cancel();
    _persistTimer = Timer(const Duration(milliseconds: 800), () {
      unawaited(_persist());
    });
  }

  Future<void> _persist() async {
    try {
      final file = await _getStoreFile();
      if (file == null) return;
      final json = {
        'sessionId': state.sessionId,
        if (state.model != null) 'model': state.model,
        'messages': _messages.where((m) => m.complete && m.subagentRunId == null).map((m) => m.toJson()).toList(),
      };
      await file.writeAsString(jsonEncode(json));
    } catch (e) {
      stderr.writeln('Failed to persist session: $e');
    }
  }

  void _initListener() {
    if (_subscribed) return;
    _subscribed = true;
    ref.listen(connectionControllerProvider, (prev, next) {
      if (prev?.status != next.status) {
        state = state.copyWith(online: next.status == ConnectionStatus.connected);
        if (next.status == ConnectionStatus.connected) {
          unawaited(syncHistory());
        } else if (prev?.status == ConnectionStatus.connected) {
          _settleInterrupted();
        }
      }
    });
    final messages = ref.read(connectionControllerProvider.notifier).messages;
    _messagesSub?.cancel();
    _messagesSub = messages.listen((ServerMessage msg) => _handle(msg), onError: (Object e) {
      state = state.copyWith(pendingError: e.toString());
    });
    if (!_ttsHooked) {
      _ttsHooked = true;
      ref.read(ttsControllerProvider.notifier).setOnDrained(_onSpeechDrained);
    }
    ref.onDispose(() {
      _messagesSub?.cancel();
      _messagesSub = null;
      _subscribed = false;
    });
  }

  /// The socket dropped: in-flight replies will not resume, so stop their
  /// spinners and free the composer instead of leaving the request "active".
  void _settleInterrupted() {
    var changed = false;
    _messages = _messages.map((m) {
      if (m.role != MessageRole.assistant || m.complete) return m;
      changed = true;
      return _settleStrayTools(
        m.copyWith(
          complete: true,
          clearStatus: true,
          errorMessage: m.content.isEmpty ? 'Connection lost' : null,
        ),
        ToolStepStatus.failed,
        'Connection lost',
      );
    }).toList();
    _activeRequestId = null;
    _voiceOriginatedRequestId = null;
    _relistenFallback?.cancel();
    _relistenFallback = null;
    if (!changed) return;
    state = state.copyWith(messages: _messages);
    _schedulePersist();
  }

  void startVoiceInput() {
    if (!state.online) return;
    if (_activeRequestId != null) return;
    ref.read(voiceControllerProvider.notifier).start(sendVoiceTranscript);
  }

  /// Single entry point for a finished voice transcript, used by every voice
  /// path (mic button, assistant gesture, continuous mode) so they behave alike.
  Future<bool> sendVoiceTranscript(String text) {
    final cfg = ref.read(settingsControllerProvider);
    return send(text, voice: cfg.voiceReplies, fromVoice: true);
  }

  void setContinuousVoice(bool value) {
    state = state.copyWith(continuousVoice: value);
    if (!value) {
      _relistenFallback?.cancel();
      _relistenFallback = null;
      _voiceOriginatedRequestId = null;
    }
  }

  void _onSpeechDrained() {
    _relistenFallback?.cancel();
    _relistenFallback = null;
    _maybeRelisten();
  }

  void _maybeRelisten() {
    if (!state.continuousVoice) return;
    if (_voiceOriginatedRequestId == null) return;
    _voiceOriginatedRequestId = null;
    if (_activeRequestId != null) return;
    if (!state.online) return;
    ref.read(voiceControllerProvider.notifier).start(sendVoiceTranscript);
  }

  void _handle(ServerMessage msg) {
    switch (msg) {
      case TokenMessage token:
        _onToken(token);
      case StreamEndMessage end:
        _onStreamEnd(end);
      case StatusMessage status:
        _onStatus(status);
      case ToolCallMessage call:
        _onToolCall(call);
      case ToolResultMessage result:
        _onToolResult(result);
      case JarvisError error:
        _onError(error);
      case VoiceResponseMessage voice:
        _onVoice(voice);
      case SessionDeletedMessage deleted:
        onSessionDeleted(deleted.sessionId);
      case SubagentEvent event:
        _onSubagentEvent(event);
      case ConfigResponseMessage() ||
            SessionsListResponse() ||
            HistoryResponse() ||
            SessionRenameResponse() ||
            SessionDeleteResponse() ||
            SessionUpdatedMessage() ||
            ProactivePendingMessage() ||
            ProactiveMessage() ||
            PongMessage() ||
            ConnectedMessage() ||
            ControlRevokeMessage() ||
            ControlStateMessage() ||
            AuditSyncAckMessage() ||
            GoogleAccountStatusMessage() ||
            UnknownMessage() || AlertFrame() || AlertPendingFrame() || AlertUpdateFrame() || DigestFrame() ||
            ModelsProvidersResponse() ||
            ModelsListResponse() ||
            ModelsRolesResponse() ||
            ModelSelectResponse() ||
            ModelsSetRoleResponse() ||
            SubagentListResponse() ||
            DataStatsResponse() ||
            MemoriesListResponse() ||
            MemoryDeleteResponse() ||
            AgendaResponse() ||
            WeatherResponse():
        break;
    }
  }

  void setModel(String? model) {
    final value = model?.trim();
    _model = (value == null || value.isEmpty) ? null : value;
    state = _model == null ? state.copyWith(clearModel: true) : state.copyWith(model: _model);
    _schedulePersist();
  }

  void _onSubagentEvent(SubagentEvent event) {
    final isNew = ref.read(subagentControllerProvider.notifier).onEvent(event);
    if (!isNew || event.depth > 0) return;
    _messages = [
      ..._messages,
      ChatMessage(id: 'subagent:${event.runId}', role: MessageRole.assistant, complete: true, subagentRunId: event.runId),
    ];
    state = state.copyWith(messages: _messages);
  }

  bool _accepts(String requestId) {
    if (_ignoredRequests.contains(requestId)) return false;
    if (_bubble(requestId) != null || _ownRequests.contains(requestId)) return true;
    return state.isProactiveChat;
  }

  Future<void> syncHistory() => _loadHistory(_sessionId!, older: false);

  Future<void> loadOlder() => _loadHistory(_sessionId!, older: true);

  Future<void> openSession(String id) async {
    if (id == _sessionId) {
      if (!state.historyLoaded) await _loadHistory(id, older: false);
      return;
    }
    _switchTo(id);
    await _loadHistory(id, older: false);
  }

  void newChat() => _switchTo(_uuid.v4(), loaded: true);

  void onSessionDeleted(String id) {
    if (id == _sessionId) newChat();
  }

  void _switchTo(String id, {bool loaded = false}) {
    final active = _activeRequestId;
    if (active != null) {
      cancel();
      _ignoredRequests.add(active);
    }
    for (final m in _messages) {
      if (!m.complete) _ignoredRequests.add(m.id);
    }
    _messages = [];
    _activeRequestId = null;
    _voiceOriginatedRequestId = null;
    _relistenFallback?.cancel();
    _relistenFallback = null;
    _callToMessage.clear();
    _runningCalls.clear();
    _speakRequestIds.clear();
    _ownRequests.clear();
    _historyCursor = null;
    _sessionId = id;
    _model = null;
    ref.read(ttsControllerProvider.notifier).clear();
    ref.read(draftControllerProvider.notifier).clear();
    state = ChatState(
      sessionId: id,
      online: state.online,
      continuousVoice: state.continuousVoice,
      historyLoaded: loaded,
    );
    _schedulePersist();
  }

  Future<void> _loadHistory(String sessionId, {required bool older}) async {
    if (ref.read(connectionControllerProvider).status != ConnectionStatus.connected) return;
    if (older) {
      if (_historyCursor == null || state.loadingOlder || state.loadingHistory) return;
      state = state.copyWith(loadingOlder: true);
    } else {
      state = state.copyWith(loadingHistory: true, clearHistoryError: true);
    }
    final connection = ref.read(connectionControllerProvider.notifier);
    try {
      final reply = await connection.request<HistoryResponse>(
        SessionRequests.history(
          connection.newRequestId(),
          sessionId,
          limit: historyPageSize,
          before: older ? _historyCursor : null,
        ),
        timeout: const Duration(seconds: 20),
      );
      if (_sessionId != sessionId) return;
      final fetched = historyToMessages(reply.messages);
      if (older) {
        _messages = mergeOlderMessages(fetched, _messages);
      } else {
        _messages = mergeTailMessages(fetched, liveTail(_messages));
        final model = reply.model;
        if (model != null && model.isNotEmpty) _model = model;
      }
      _historyCursor = reply.nextCursor;
      state = state.copyWith(
        messages: _messages,
        model: _model,
        loadingHistory: false,
        loadingOlder: false,
        hasOlder: _historyCursor != null,
        historyLoaded: true,
        clearHistoryError: true,
      );
    } on ServerRequestError catch (e) {
      if (_sessionId != sessionId) return;
      state = state.copyWith(
        loadingHistory: false,
        loadingOlder: false,
        historyLoaded: true,
        hasOlder: false,
        historyError: e.code == 'CONVERSATION_NOT_FOUND' ? null : e.message,
        clearHistoryError: e.code == 'CONVERSATION_NOT_FOUND',
      );
    } catch (e) {
      if (_sessionId != sessionId) return;
      state = state.copyWith(loadingHistory: false, loadingOlder: false, historyLoaded: true, historyError: '$e');
    }
  }

  ChatMessage? _bubble(String id) {
    for (final m in _messages) {
      if (m.id == id) return m;
    }
    return null;
  }

  String? _messageForCall(String callId) => _callToMessage[callId];

  ChatMessage _ensureBubble(String requestId, {bool proactive = false, bool subagent = false}) {
    final existing = _bubble(requestId);
    if (existing != null) return existing;
    // _activeRequestId is only ever set by send(): server-initiated requests
    // (scheduled tasks, subagents) must not lock the composer.
    final bubble = ChatMessage(id: requestId, role: MessageRole.assistant, proactive: proactive, subagent: subagent);
    _messages = [..._messages, bubble];
    state = state.copyWith(messages: _messages);
    return bubble;
  }

  void _onToolCall(ToolCallMessage call) {
    if (_callToMessage.containsKey(call.callId)) return;
    if (!_accepts(call.requestId)) return;
    final bubble = _ensureBubble(call.requestId);
    _callToMessage[call.callId] = bubble.id;
    _callMeta[call.callId] = (sessionId: call.sessionId, risk: call.risk);
    final systemCard = call.isDevice;
    final step = ToolStep(
      callId: call.callId,
      name: call.tool,
      params: call.params,
      requiresApproval: call.approvalRequired,
      executor: call.executor,
      status: systemCard && !call.approvalRequired
          ? ToolStepStatus.running
          : (call.approvalRequired ? ToolStepStatus.awaitingApproval : ToolStepStatus.running),
    );
    _replace(bubble.copyWith(tools: [...bubble.tools, step]));
    if (systemCard && !call.approvalRequired) {
      unawaited(_runDeviceStep(bubble.id, step));
    }
  }

  Future<void> _runDeviceStep(String requestId, ToolStep step) async {
    if (_runningCalls.contains(step.callId)) return;
    _runningCalls.add(step.callId);
    try {
      final idxBefore = _stepIndex(requestId, step.callId);
      if (idxBefore != null) {
        _updateStep(requestId, step.callId, status: ToolStepStatus.running);
      }
      final config = ref.read(settingsControllerProvider);
      final meta = _callMeta.remove(step.callId);
      final result = await ref.read(deviceControlProvider).run(
            deviceId: config.effectiveDeviceId,
            callId: step.callId,
            tool: step.name,
            params: step.params,
            sessionId: meta?.sessionId,
            risk: meta?.risk,
            action: () => DeviceToolExecutor.instance.execute(step.name, step.params, config),
          );
      ref.read(connectionControllerProvider.notifier).sendToolExecuteResult(requestId, step.callId, result);
      _updateStep(requestId, step.callId, status: result.success ? ToolStepStatus.done : ToolStepStatus.failed,
          error: result.error, result: result.success ? _prettifyResult(result.data) : null);
    } finally {
      _runningCalls.remove(step.callId);
    }
  }

  int? _stepIndex(String requestId, String callId) {
    final bubble = _bubble(requestId);
    if (bubble == null) return null;
    final idx = bubble.tools.indexWhere((t) => t.callId == callId);
    return idx < 0 ? null : idx;
  }

  void _updateStep(String requestId, String callId, {ToolStepStatus? status, String? error, String? result}) {
    final bubble = _bubble(_messageForCall(callId) ?? requestId);
    if (bubble == null) return;
    final idx = bubble.tools.indexWhere((t) => t.callId == callId);
    if (idx < 0) return;
    final tools = [...bubble.tools];
    tools[idx] = tools[idx].copyWith(status: status, error: error, result: result);
    _replace(bubble.copyWith(tools: tools));
  }

  void _onToolResult(ToolResultMessage result) {
    final messageId = _messageForCall(result.callId);
    if (messageId == null) return;
    final bubble = _bubble(messageId);
    if (bubble == null) return;
    final idx = bubble.tools.indexWhere((t) => t.callId == result.callId);
    if (idx < 0) return;
    final tools = [...bubble.tools];
    tools[idx] = tools[idx].copyWith(
      status: result.success ? ToolStepStatus.done : ToolStepStatus.failed,
      error: result.error,
      result: result.success ? _prettifyResult(result.data) : null,
    );
    _replace(bubble.copyWith(tools: tools));
  }

  void approveTool(String callId) {
    final messageId = _messageForCall(callId);
    if (messageId == null) return;
    final bubble = _bubble(messageId);
    if (bubble == null) return;
    if (bubble.tools.any((t) => t.callId == callId && t.isDeviceTool)) {
      final step = bubble.tools.firstWhere((t) => t.callId == callId);
      final tools = bubble.tools.map((t) => t.callId == callId ? t.copyWith(status: ToolStepStatus.running) : t).toList();
      _replace(bubble.copyWith(tools: tools));
      unawaited(_runDeviceStep(bubble.id, step));
      return;
    }
    ref.read(connectionControllerProvider.notifier).sendToolResponse(bubble.id, callId, action: 'approve');
    final tools = bubble.tools.map((t) => t.callId == callId ? t.copyWith(status: ToolStepStatus.running) : t).toList();
    _replace(bubble.copyWith(tools: tools));
  }

  void denyTool(String callId) {
    final messageId = _messageForCall(callId);
    if (messageId == null) return;
    final bubble = _bubble(messageId);
    if (bubble == null) return;
    if (bubble.tools.any((t) => t.callId == callId && t.isDeviceTool)) {
      ref.read(connectionControllerProvider.notifier).sendToolExecuteResult(
            bubble.id,
            callId,
            const DeviceToolResult(success: false, error: 'Denied'),
          );
    } else {
      ref.read(connectionControllerProvider.notifier).sendToolResponse(bubble.id, callId, action: 'deny');
    }
    final tools = bubble.tools.map((t) => t.callId == callId ? t.copyWith(status: ToolStepStatus.denied) : t).toList();
    _replace(bubble.copyWith(tools: tools));
  }

  static ChatMessage _settleStrayTools(ChatMessage bubble, ToolStepStatus status, String error) {
    final hasStray = bubble.tools.any(
        (t) => t.status == ToolStepStatus.running || t.status == ToolStepStatus.awaitingApproval);
    if (!hasStray) return bubble;
    final tools = bubble.tools
        .map((t) => (t.status == ToolStepStatus.running || t.status == ToolStepStatus.awaitingApproval)
            ? t.copyWith(status: status, error: error)
            : t)
        .toList();
    return bubble.copyWith(tools: tools);
  }

  static String _prettifyResult(Object? data) {
    if (data is String) {
      return data.length > 2000 ? '${data.substring(0, 2000)}…' : data;
    }
    final json = const JsonEncoder.withIndent('  ').convert(data);
    return json.length > 4000 ? '${json.substring(0, 4000)}…' : json;
  }

  void _onToken(TokenMessage token) {
    if (token.subagentRunId != null) return;
    if (!token.subagent && !_accepts(token.requestId)) return;
    final bubble = _ensureBubble(token.requestId, proactive: token.proactive, subagent: token.subagent);
    final updated = token.kind == TokenKind.thinking
        ? bubble.copyWith(thinking: _appendStreamChunk(bubble.thinking, token.content))
        : bubble.copyWith(content: _appendStreamChunk(bubble.content, token.content));
    _replace(updated);
  }

  static String _appendStreamChunk(String current, String chunk) {
    return current + chunk;
  }

  void _onStreamEnd(StreamEndMessage end) {
    if (end.subagentRunId != null) return;
    if (!end.subagent && !_accepts(end.requestId)) return;
    final bubble = _ensureBubble(end.requestId, proactive: end.proactive, subagent: end.subagent);
    if (_activeRequestId == end.requestId) _activeRequestId = null;
    final completed =
        _settleStrayTools(bubble.asCompleteWith(end.fullResponse, finalModel: end.model), ToolStepStatus.failed, 'No result received');
    _replace(completed);
    if (state.continuousVoice && end.requestId == _voiceOriginatedRequestId) {
      _relistenFallback?.cancel();
      _relistenFallback = Timer(const Duration(milliseconds: 600), _maybeRelisten);
    }
  }

  void _onStatus(StatusMessage status) {
    final requestId = status.requestId;
    if (requestId == null) return;
    if (!_accepts(requestId)) return;
    final existing = _bubble(requestId);
    if (existing == null) {
      _replace(_ensureBubble(requestId).copyWith(status: status.status));
      return;
    }
    if (existing.complete) return;
    _replace(existing.copyWith(status: status.status));
  }

  void _onError(JarvisError error) {
    final requestId = error.requestId;
    if (requestId != null) {
      if (_ignoredRequests.contains(requestId)) return;
      final bubble = _ensureBubble(requestId);
      if (_activeRequestId == requestId) _activeRequestId = null;
      final settled = _settleStrayTools(
          bubble.copyWith(errorMessage: error.message, complete: true, clearStatus: true),
          ToolStepStatus.failed,
          error.message);
      _replace(settled);
      return;
    }
    state = state.copyWith(pendingError: error.message);
  }

  void _onVoice(VoiceResponseMessage voice) {
    final cfg = ref.read(settingsControllerProvider);
    if (!cfg.voiceReplies && !_speakRequestIds.contains(voice.requestId)) return;
    if (voice.requestId == _voiceOriginatedRequestId) {
      _relistenFallback?.cancel();
      _relistenFallback = null;
    }
    Uint8List bytes = Uint8List(0);
    if (voice.audio != null) {
      try {
        bytes = base64Decode(voice.audio!);
      } catch (e) {
        debugPrint('Jarvis: failed to decode voice audio: $e');
      }
    }
    ref.read(ttsControllerProvider.notifier).enqueue(bytes, isFinal: voice.isFinal);
  }

  void _replace(ChatMessage updated) {
    _messages = _messages.map((m) => m.id == updated.id ? updated : m).toList();
    state = state.copyWith(messages: _messages);
    if (updated.complete) _schedulePersist();
  }

  /// Returns true if the message was sent.
  Future<bool> send(String text, {String? model, bool voice = false, bool fromVoice = false}) async {
    final draft = ref.read(draftControllerProvider);
    final ready = draft.ready;
    if (text.trim().isEmpty && ready.isEmpty) return false;
    if (draft.uploading) {
      state = state.copyWith(pendingError: 'Wait for the attachments to finish uploading.');
      return false;
    }
    final attachments = [
      for (final a in ready)
        MessageAttachment(ref: a.ref!, name: a.name, mime: a.mime, kind: a.kind, size: a.size),
    ];
    final sent = await _dispatch(text, attachments, model: model, voice: voice, fromVoice: fromVoice);
    if (sent && attachments.isNotEmpty) ref.read(draftControllerProvider.notifier).clear();
    return sent;
  }

  Future<bool> _dispatch(
    String text,
    List<MessageAttachment> attachments, {
    String? model,
    bool voice = false,
    bool fromVoice = false,
  }) async {
    if (_activeRequestId != null) {
      state = state.copyWith(pendingError: "Jarvis is still answering — tap stop first, or wait.");
      return false;
    }
    final requestId = _uuid.v4();
    final defaultModel = ref.read(settingsControllerProvider).model;
    final effectiveModel = _firstNonBlank([model, state.model, defaultModel]);
    final blocked = visionBlockFor(
      hasImages: attachments.any((a) => a.isImage),
      model: ref.read(modelsControllerProvider).find(effectiveModel),
    );
    if (blocked != null) {
      state = state.copyWith(pendingError: blocked.message);
      return false;
    }
    final sent = ref.read(connectionControllerProvider.notifier).sendChat(
          id: requestId,
          content: text,
          sessionId: state.sessionId,
          model: effectiveModel,
          attachments: [
            for (final a in attachments)
              if (!a.ref.startsWith('inline-')) AttachmentRef(name: a.name, mime: a.mime, ref: a.ref),
          ],
          voice: voice,
        );
    if (!sent) {
      state = state.copyWith(pendingError: 'Not connected to Jarvis.');
      return false;
    }
    _activeRequestId = requestId;
    _ownRequests.add(requestId);
    _voiceOriginatedRequestId = (voice || fromVoice) ? requestId : null;
    final userMsg = ChatMessage(id: _uuid.v4(), role: MessageRole.user, content: text, attachments: attachments, complete: true);
    _messages = [..._messages, userMsg];
    state = state.copyWith(messages: _messages, clearError: true);
    _schedulePersist();
    return true;
  }

  static String? _firstNonBlank(List<String?> values) {
    for (final v in values) {
      if (v != null && v.trim().isNotEmpty) return v.trim();
    }
    return null;
  }

  /// Re-sends the most recent user message (used by the "Retry" action on
  /// error bubbles). Returns true if it was sent.
  Future<bool> retryLast({String? model}) {
    for (var i = _messages.length - 1; i >= 0; i--) {
      final m = _messages[i];
      if (m.role == MessageRole.user) return _dispatch(m.content, m.attachments, model: model);
    }
    return Future.value(false);
  }

  void speakMessage(String messageId, String text) {
    if (text.trim().isEmpty) return;
    _speakRequestIds.add(messageId);
    ref.read(connectionControllerProvider.notifier).sendSpeak(text: text, requestId: messageId);
  }

  void cancel() {
    final requestId = _activeRequestId;
    if (requestId == null) return;
    ref.read(connectionControllerProvider.notifier).sendCancel(requestId);
    final bubble = _bubble(requestId);
    if (bubble != null) {
      final tools = bubble.tools
          .map((t) => t.status == ToolStepStatus.running ||
                  t.status == ToolStepStatus.awaitingApproval
              ? t.copyWith(status: ToolStepStatus.denied, error: 'Cancelled')
              : t)
          .toList();
      _replace(bubble.copyWith(
        tools: tools,
        complete: true,
        clearStatus: true,
        errorMessage: bubble.content.isEmpty && bubble.tools.isEmpty ? 'Stopped' : null,
      ));
    }
    _activeRequestId = null;
    _voiceOriginatedRequestId = null;
    _relistenFallback?.cancel();
    _relistenFallback = null;
    ref.read(ttsControllerProvider.notifier).clear();
  }

  void clearPendingError() {
    state = state.copyWith(clearError: true);
  }

  Future<void> reset() async {
    newChat();
  }
}

final chatControllerProvider = NotifierProvider<ChatController, ChatState>(ChatController.new);

final _attachmentBlock = RegExp(r'<attachment name="((?:[^"\\]|\\.)*)">\n([\s\S]*?)\n</attachment>');

String _unescapeName(String raw) {
  try {
    return jsonDecode('"$raw"') as String;
  } catch (_) {
    return raw;
  }
}

({String text, List<MessageAttachment> files}) splitTextAttachments(String content, int seq) {
  final files = <MessageAttachment>[];
  final text = content.replaceAllMapped(_attachmentBlock, (m) {
    final body = m.group(2) ?? '';
    files.add(MessageAttachment(
      ref: 'inline-$seq-${files.length}',
      name: _unescapeName(m.group(1) ?? 'attachment'),
      mime: 'text/plain',
      kind: AttachmentKind.text,
      size: utf8.encode(body).length,
      inlineText: body,
    ));
    return '';
  }).trim();
  return (text: text, files: files);
}

String _clip(String value) => value.length > 2000 ? '${value.substring(0, 2000)}…' : value;

List<ChatMessage> historyToMessages(List<HistoryMessage> history) {
  final ordered = [...history]..sort((a, b) => a.seq.compareTo(b.seq));
  final out = <ChatMessage>[];
  ChatMessage? current;

  ChatMessage assistant(HistoryMessage m) {
    return current ??= () {
      final created = ChatMessage(
        id: 'h${m.seq}',
        role: MessageRole.assistant,
        complete: true,
        restored: true,
        seq: m.seq,
        model: m.model,
        createdAt: DateTime.fromMillisecondsSinceEpoch(m.createdAt),
      );
      out.add(created);
      return created;
    }();
  }

  void put(ChatMessage next) {
    out[out.length - 1] = next;
    current = next;
  }

  for (final m in ordered) {
    if (m.role == 'user') {
      current = null;
      final split = splitTextAttachments(m.content, m.seq);
      out.add(ChatMessage(
        id: 'h${m.seq}',
        role: MessageRole.user,
        content: split.text,
        complete: true,
        restored: true,
        seq: m.seq,
        createdAt: DateTime.fromMillisecondsSinceEpoch(m.createdAt),
        attachments: [
          for (final i in m.images)
            MessageAttachment(ref: i.ref, name: i.name, mime: i.mime, kind: AttachmentKind.image),
          ...split.files,
        ],
      ));
    } else if (m.role == 'assistant') {
      var bubble = assistant(m);
      final text = m.content.trim();
      final tools = [...bubble.tools];
      for (final call in m.toolCalls) {
        final callId = call.id ?? '${m.seq}-${call.name}';
        if (tools.any((t) => t.callId == callId)) continue;
        tools.add(ToolStep(callId: callId, name: call.name, params: call.arguments, status: ToolStepStatus.done));
      }
      bubble = bubble.copyWith(
        content: text.isEmpty ? bubble.content : (bubble.content.isEmpty ? text : '${bubble.content}\n\n$text'),
        model: m.model,
        tools: tools,
      );
      put(bubble);
    } else {
      final bubble = assistant(m);
      final callId = m.toolCallId ?? '${m.seq}-${m.toolName ?? 'tool'}';
      final tools = [...bubble.tools];
      final index = tools.indexWhere((t) => t.callId == callId);
      if (index >= 0) {
        tools[index] = tools[index].copyWith(status: ToolStepStatus.done, result: _clip(m.content));
      } else {
        tools.add(ToolStep(callId: callId, name: m.toolName ?? 'tool', params: const {}, status: ToolStepStatus.done, result: _clip(m.content)));
      }
      put(bubble.copyWith(tools: tools));
    }
  }
  return [for (final m in out) if (m.role == MessageRole.user || m.content.isNotEmpty || m.tools.isNotEmpty) m];
}

List<ChatMessage> liveTail(List<ChatMessage> messages) {
  final open = messages.lastIndexWhere((m) => !m.complete && m.role == MessageRole.assistant && m.subagentRunId == null);
  if (open < 0) return const [];
  final start = open > 0 && messages[open - 1].role == MessageRole.user ? open - 1 : open;
  return messages.sublist(start);
}

List<ChatMessage> mergeTailMessages(List<ChatMessage> history, List<ChatMessage> tail) {
  if (tail.isEmpty) return history;
  var base = history;
  final first = tail.first;
  if (first.role == MessageRole.user) {
    final at = history.lastIndexWhere((m) => m.role == MessageRole.user && m.content == first.content);
    if (at >= 0) base = history.sublist(0, at);
  }
  return [...base, ...tail];
}

List<ChatMessage> mergeOlderMessages(List<ChatMessage> older, List<ChatMessage> existing) {
  final seen = existing.map((m) => m.id).toSet();
  final fresh = [for (final m in older) if (!seen.contains(m.id)) m];
  if (fresh.isEmpty || existing.isEmpty) return [...fresh, ...existing];
  final tail = fresh.last;
  final head = existing.first;
  if (tail.role == MessageRole.assistant && head.role == MessageRole.assistant && tail.seq != null && head.seq != null) {
    final tools = [...tail.tools];
    for (final step in head.tools) {
      final at = tools.indexWhere((t) => t.callId == step.callId);
      if (at < 0) {
        tools.add(step);
      } else {
        final earlier = tools[at];
        tools[at] = ToolStep(
          callId: earlier.callId,
          name: earlier.name,
          params: earlier.params.isNotEmpty ? earlier.params : step.params,
          status: step.status,
          result: step.result ?? earlier.result,
          error: step.error ?? earlier.error,
          executor: earlier.executor,
        );
      }
    }
    final merged = tail.copyWith(
      content: [tail.content, head.content].where((c) => c.isNotEmpty).join('\n\n'),
      model: head.model ?? tail.model,
      tools: tools,
    );
    return [...fresh.sublist(0, fresh.length - 1), merged, ...existing.skip(1)];
  }
  return [...fresh, ...existing];
}
