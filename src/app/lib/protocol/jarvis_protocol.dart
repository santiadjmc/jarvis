import 'dart:convert';

import '../alerts/alert_models.dart';

enum TokenKind { assistant, thinking }

class AttachmentRef {
  const AttachmentRef({required this.name, required this.mime, required this.ref});

  final String name;
  final String mime;
  final String ref;

  Map<String, dynamic> toJson() => {'name': name, 'mime': mime, 'ref': ref};
}

class ChatMessage {
  const ChatMessage({
    required this.id,
    required this.content,
    this.attachments = const [],
    this.sessionId,
    this.model,
    this.systemPrompt,
    this.stream = true,
    this.voice = false,
    required this.timestamp,
  });

  final String id;
  final String content;
  final List<AttachmentRef> attachments;
  final String? sessionId;
  final String? model;
  final String? systemPrompt;
  final bool stream;
  final bool voice;
  final int timestamp;

  Map<String, dynamic> toJson() => {
        'type': 'chat',
        'id': id,
        'content': content,
        if (attachments.isNotEmpty) 'attachments': [for (final a in attachments) a.toJson()],
        if (sessionId != null) 'sessionId': sessionId,
        if (model != null) 'model': model,
        if (systemPrompt != null) 'systemPrompt': systemPrompt,
        'stream': stream,
        'voice': voice,
        'timestamp': timestamp,
      };
}

class PingMessage {
  const PingMessage({required this.id, required this.timestamp});

  final String id;
  final int timestamp;

  Map<String, dynamic> toJson() => {'type': 'ping', 'id': id, 'timestamp': timestamp};
}

class CancelMessage {
  const CancelMessage({required this.id, required this.requestId});

  final String id;
  final String requestId;

  Map<String, dynamic> toJson() => {'type': 'cancel', 'id': id, 'requestId': requestId};
}

class ToolResponseMessage {
  const ToolResponseMessage({
    required this.id,
    required this.requestId,
    required this.callId,
    required this.action,
  });

  final String id;
  final String requestId;
  final String callId;
  final String action;

  Map<String, dynamic> toJson() => {
        'type': 'tool_response',
        'id': id,
        'requestId': requestId,
        'callId': callId,
        'action': action,
      };
}

class DeviceHelloMessage {
  const DeviceHelloMessage({
    required this.id,
    required this.deviceId,
    this.deviceName,
    this.deviceType,
    this.capabilities = const [],
  });

  final String id;
  final String deviceId;
  final String? deviceName;
  final String? deviceType;
  final List<String> capabilities;

  Map<String, dynamic> toJson() => {
        'type': 'device_hello',
        'id': id,
        'deviceId': deviceId,
        if (deviceName != null) 'deviceName': deviceName,
        if (deviceType != null) 'deviceType': deviceType,
        'capabilities': capabilities,
      };
}

class ToolExecuteResultMessage {
  const ToolExecuteResultMessage({
    required this.id,
    required this.requestId,
    required this.callId,
    required this.success,
    this.data,
    this.error,
    this.executionTimeMs,
  });

  final String id;
  final String requestId;
  final String callId;
  final bool success;
  final Object? data;
  final String? error;
  final int? executionTimeMs;

  Map<String, dynamic> toJson() => {
        'type': 'tool_execute_result',
        'id': id,
        'requestId': requestId,
        'callId': callId,
        'success': success,
        if (data != null) 'data': data,
        if (error != null) 'error': error,
        if (executionTimeMs != null) 'executionTimeMs': executionTimeMs,
      };
}

class SpeakMessage {
  const SpeakMessage({required this.id, required this.text, this.timestamp});

  final String id;
  final String text;
  final int? timestamp;

  Map<String, dynamic> toJson() => {
        'type': 'speak',
        'id': id,
        'text': text,
        if (timestamp != null) 'timestamp': timestamp,
      };
}

class ConfigGetMessage {
  const ConfigGetMessage({required this.id, required this.key});

  final String id;
  final String key;

  Map<String, dynamic> toJson() => {'type': 'config', 'id': id, 'action': 'get', 'key': key};
}

class ConfigSetMessage {
  const ConfigSetMessage({required this.id, required this.key, required this.value});

  final String id;
  final String key;
  final Object? value;

  Map<String, dynamic> toJson() => {'type': 'config', 'id': id, 'action': 'set', 'key': key, 'value': value};
}

class TokenMessage extends ServerMessage {
  const TokenMessage({
    required this.id,
    required this.content,
    required this.requestId,
    required this.kind,
    this.proactive = false,
    this.subagent = false,
    this.subagentRunId,
  });

  final String id;
  final String content;
  final String requestId;
  final TokenKind kind;
  final bool proactive;
  final bool subagent;

  final String? subagentRunId;

  factory TokenMessage.fromJson(Map<String, dynamic> json) {
    final kind = switch (json['kind'] as String?) {
      'thinking' => TokenKind.thinking,
      _ => TokenKind.assistant,
    };
    return TokenMessage(
      id: json['id'] as String,
      content: json['content'] as String,
      requestId: json['requestId'] as String,
      kind: kind,
      proactive: json['proactive'] as bool? ?? false,
      subagent: json['subagent'] as bool? ?? false,
      subagentRunId: json['subagentRunId'] as String?,
    );
  }
}

class StreamEndMessage extends ServerMessage {
  const StreamEndMessage({
    required this.id,
    required this.requestId,
    required this.fullResponse,
    required this.model,
    this.proactive = false,
    this.subagent = false,
    this.subagentRunId,
  });

  final String id;
  final String requestId;
  final String fullResponse;
  final String model;
  final bool proactive;
  final bool subagent;
  final String? subagentRunId;

  factory StreamEndMessage.fromJson(Map<String, dynamic> json) => StreamEndMessage(
        id: json['id'] as String,
        requestId: json['requestId'] as String,
        fullResponse: json['fullResponse'] as String,
        model: json['model'] as String,
        proactive: json['proactive'] as bool? ?? false,
        subagent: json['subagent'] as bool? ?? false,
        subagentRunId: json['subagentRunId'] as String?,
      );
}

enum ChatStatus { thinking, toolCalling, searching, generating, reasoning, idle }

class StatusMessage extends ServerMessage {
  const StatusMessage({required this.id, required this.status, this.requestId, this.detail});

  final String id;
  final ChatStatus status;
  final String? requestId;
  final String? detail;

  factory StatusMessage.fromJson(Map<String, dynamic> json) => StatusMessage(
        id: json['id'] as String,
        status: _statusFromString(json['status'] as String),
        requestId: json['requestId'] as String?,
        detail: json['detail'] as String?,
      );

  static ChatStatus _statusFromString(String s) => switch (s) {
        'tool_calling' => ChatStatus.toolCalling,
        'searching' => ChatStatus.searching,
        'generating' => ChatStatus.generating,
        'reasoning' => ChatStatus.reasoning,
        'idle' => ChatStatus.idle,
        _ => ChatStatus.thinking,
      };
}

class ToolCallMessage extends ServerMessage {
  const ToolCallMessage({
    required this.id,
    required this.requestId,
    required this.tool,
    required this.callId,
    required this.params,
    required this.approvalRequired,
    this.executor,
    this.sessionId,
    this.risk,
  });

  final String id;
  final String requestId;
  final String tool;
  final String callId;
  final Map<String, dynamic> params;
  final bool approvalRequired;
  final String? executor;
  final String? sessionId;
  final String? risk;

  bool get isDevice => executor == 'device';

  factory ToolCallMessage.fromJson(Map<String, dynamic> json) => ToolCallMessage(
        id: json['id'] as String,
        requestId: json['requestId'] as String,
        tool: json['tool'] as String,
        callId: json['callId'] as String,
        params: (json['params'] as Map<String, dynamic>? ?? const {}),
        approvalRequired: json['approvalRequired'] as bool? ?? false,
        executor: json['executor'] as String?,
        sessionId: json['sessionId'] as String?,
        risk: json['risk'] as String?,
      );
}

class ControlRevokeMessage extends ServerMessage {
  const ControlRevokeMessage({required this.kill, required this.reason, this.deviceId, this.sessionId});

  final bool kill;
  final String reason;
  final String? deviceId;
  final String? sessionId;

  factory ControlRevokeMessage.fromJson(Map<String, dynamic> json) => ControlRevokeMessage(
        kill: json['kill'] as bool? ?? false,
        reason: json['reason'] as String? ?? '',
        deviceId: json['deviceId'] as String?,
        sessionId: json['sessionId'] as String?,
      );
}

class ControlSessionInfo {
  const ControlSessionInfo({
    required this.id,
    required this.deviceId,
    required this.scopes,
    required this.maxRisk,
    required this.expiresAt,
  });

  final String id;
  final String deviceId;
  final List<String> scopes;
  final String maxRisk;
  final DateTime expiresAt;

  factory ControlSessionInfo.fromJson(Map<String, dynamic> json) => ControlSessionInfo(
        id: json['id'] as String,
        deviceId: json['deviceId'] as String,
        scopes: (json['scopes'] as List<dynamic>? ?? const []).whereType<String>().toList(),
        maxRisk: json['maxRisk'] as String? ?? 'R1',
        expiresAt: DateTime.fromMillisecondsSinceEpoch((json['expiresAt'] as num).toInt()),
      );
}

class ControlStateMessage extends ServerMessage {
  const ControlStateMessage({required this.killedAll, required this.killedDevices, required this.sessions});

  final bool killedAll;
  final List<String> killedDevices;
  final List<ControlSessionInfo> sessions;

  factory ControlStateMessage.fromJson(Map<String, dynamic> json) => ControlStateMessage(
        killedAll: json['killedAll'] as bool? ?? false,
        killedDevices: (json['killedDevices'] as List<dynamic>? ?? const []).whereType<String>().toList(),
        sessions: (json['sessions'] as List<dynamic>? ?? const [])
            .whereType<Map<String, dynamic>>()
            .map(ControlSessionInfo.fromJson)
            .toList(),
      );
}

class AuditSyncAckMessage extends ServerMessage {
  const AuditSyncAckMessage({required this.accepted, required this.lastSeq, this.rejected});

  final int accepted;
  final int lastSeq;
  final String? rejected;

  factory AuditSyncAckMessage.fromJson(Map<String, dynamic> json) => AuditSyncAckMessage(
        accepted: (json['accepted'] as num?)?.toInt() ?? 0,
        lastSeq: (json['lastSeq'] as num?)?.toInt() ?? -1,
        rejected: json['rejected'] as String?,
      );
}

class DeviceControlStateMessage {
  const DeviceControlStateMessage({required this.id, required this.killed, required this.source});

  final String id;
  final bool killed;
  final String source;

  Map<String, dynamic> toJson() => {'type': 'device_control_state', 'id': id, 'killed': killed, 'source': source};
}

class AuditSyncMessage {
  const AuditSyncMessage({required this.id, required this.entries});

  final String id;
  final List<Map<String, dynamic>> entries;

  Map<String, dynamic> toJson() => {'type': 'audit_sync', 'id': id, 'entries': entries};
}

class ToolResultMessage extends ServerMessage {
  const ToolResultMessage({
    required this.id,
    required this.requestId,
    required this.tool,
    required this.callId,
    required this.success,
    this.data,
    this.error,
  });

  final String id;
  final String requestId;
  final String tool;
  final String callId;
  final bool success;
  final Object? data;
  final String? error;

  factory ToolResultMessage.fromJson(Map<String, dynamic> json) => ToolResultMessage(
        id: json['id'] as String,
        requestId: json['requestId'] as String,
        tool: json['tool'] as String,
        callId: json['callId'] as String,
        success: json['success'] as bool? ?? false,
        data: json['data'],
        error: json['error'] as String?,
      );
}

class VoiceResponseMessage extends ServerMessage {
  const VoiceResponseMessage({
    required this.id,
    required this.requestId,
    required this.seq,
    required this.isFinal,
    this.audio,
    this.format,
    this.sampleRate,
  });

  final String id;
  final String requestId;
  final int seq;
  final bool isFinal;
  final String? audio;
  final String? format;
  final int? sampleRate;

  factory VoiceResponseMessage.fromJson(Map<String, dynamic> json) => VoiceResponseMessage(
        id: json['id'] as String,
        requestId: json['requestId'] as String,
        seq: json['seq'] as int? ?? 1,
        isFinal: json['final'] as bool? ?? true,
        audio: json['audio'] as String?,
        format: json['format'] as String?,
        sampleRate: json['sampleRate'] as int?,
      );
}

class JarvisError extends ServerMessage {
  const JarvisError({required this.id, required this.code, required this.message, this.requestId});

  final String id;
  final String code;
  final String message;
  final String? requestId;

  factory JarvisError.fromJson(Map<String, dynamic> json) => JarvisError(
        id: json['id'] as String,
        code: json['code'] as String,
        message: json['message'] as String,
        requestId: json['requestId'] as String?,
      );
}

class PongMessage extends ServerMessage {
  const PongMessage({required this.id, required this.timestamp, required this.serverTime});

  final String id;
  final int timestamp;
  final int serverTime;

  factory PongMessage.fromJson(Map<String, dynamic> json) => PongMessage(
        id: json['id'] as String,
        timestamp: json['timestamp'] as int,
        serverTime: json['serverTime'] as int,
      );
}

class ConfigResponseMessage extends ServerMessage {
  const ConfigResponseMessage({required this.id, required this.key, required this.value});

  final String id;
  final String key;
  final Object? value;

  factory ConfigResponseMessage.fromJson(Map<String, dynamic> json) => ConfigResponseMessage(
        id: json['id'] as String,
        key: json['key'] as String,
        value: json['value'],
      );
}

class GoogleAccountStatusMessage extends ServerMessage {
  const GoogleAccountStatusMessage({required this.connected});

  final bool connected;

  factory GoogleAccountStatusMessage.fromJson(Map<String, dynamic> json) => GoogleAccountStatusMessage(
        connected: json['connected'] as bool? ?? false,
      );
}

enum Autonomy {
  ask,
  on,
  full;

  static Autonomy? parse(Object? value) => switch (value) {
        'ask' => Autonomy.ask,
        'on' => Autonomy.on,
        'full' => Autonomy.full,
        _ => null,
      };

  String get wire => name;

  bool isRaiseFrom(Autonomy? from) => index > (from ?? Autonomy.ask).index;
}

class ConnectedMessage extends ServerMessage {
  const ConnectedMessage({
    required this.clientId,
    required this.serverTime,
    this.deviceId,
    this.features = const {},
    this.autonomy,
    this.admin,
  });

  factory ConnectedMessage.fromJson(Map<String, dynamic> json) => ConnectedMessage(
        clientId: json['clientId'] as String,
        serverTime: json['serverTime'] as int,
        deviceId: json['deviceId'] as String?,
        features: {
          for (final f in json['features'] as List<dynamic>? ?? const [])
            if (f is String) f,
        },
        autonomy: Autonomy.parse(json['autonomy']),
        admin: json['admin'] as bool?,
      );

  final Set<String> features;
  final Autonomy? autonomy;
  final bool? admin;

  final String clientId;
  final int serverTime;
  final String? deviceId;
}


enum ProviderHealthState { ok, down, disabled, unknown }

class ProviderHealth {
  const ProviderHealth({this.state = ProviderHealthState.unknown, this.latencyMs, this.modelCount, this.error, this.detail});

  final ProviderHealthState state;
  final int? latencyMs;
  final int? modelCount;
  final String? error;
  final String? detail;

  factory ProviderHealth.fromJson(Map<String, dynamic> json) => ProviderHealth(
        state: ProviderHealthState.values.asNameMap()[json['state']] ?? ProviderHealthState.unknown,
        latencyMs: (json['latencyMs'] as num?)?.toInt(),
        modelCount: (json['modelCount'] as num?)?.toInt(),
        error: json['error'] as String?,
        detail: _cleanDetail(json['detail']),
      );

  static String? _cleanDetail(Object? value) {
    if (value is! String) return null;
    final text = value.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (text.isEmpty) return null;
    return text.length > 120 ? '${text.substring(0, 119)}…' : text;
  }
}

class ProviderInfo {
  const ProviderInfo({
    required this.id,
    required this.type,
    required this.enabled,
    this.isDefault = false,
    this.keyConfigured = false,
    this.endpoint,
    this.health = const ProviderHealth(),
  });

  final String id;
  final String type;
  final bool enabled;
  final bool isDefault;
  final bool keyConfigured;
  final String? endpoint;
  final ProviderHealth health;

  factory ProviderInfo.fromJson(Map<String, dynamic> json) => ProviderInfo(
        id: json['id'] as String,
        type: json['type'] as String? ?? 'unknown',
        enabled: json['enabled'] as bool? ?? true,
        isDefault: json['isDefault'] as bool? ?? false,
        keyConfigured: json['keyConfigured'] as bool? ?? false,
        endpoint: json['endpoint'] as String?,
        health: json['health'] is Map<String, dynamic> ? ProviderHealth.fromJson(json['health'] as Map<String, dynamic>) : const ProviderHealth(),
      );
}

class ModelInfo {
  const ModelInfo({
    required this.ref,
    required this.provider,
    required this.model,
    String? displayName,
    this.alias,
    this.contextWindow,
    this.capabilities = const [],
    this.kind = 'chat',
    this.discovered = false,
  }) : displayName = displayName ?? model;

  final String ref;
  final String provider;
  final String model;
  final String displayName;
  final String? alias;
  final int? contextWindow;
  final List<String> capabilities;
  final String kind;
  final bool discovered;

  bool get isEmbedding => kind == 'embedding';

  factory ModelInfo.fromJson(Map<String, dynamic> json) => ModelInfo(
        ref: json['ref'] as String,
        provider: json['provider'] as String? ?? '',
        model: json['model'] as String,
        displayName: json['displayName'] as String?,
        alias: json['alias'] as String?,
        contextWindow: (json['contextWindow'] as num?)?.toInt(),
        capabilities: [for (final c in json['capabilities'] as List<dynamic>? ?? const []) c.toString()],
        kind: json['kind'] as String? ?? 'chat',
        discovered: json['source'] == 'discovered',
      );
}

class RoleAssignments {
  const RoleAssignments({required this.fast, required this.deep, this.embedding, this.subagent});

  final String fast;
  final String deep;
  final String? embedding;
  final String? subagent;

  static const roleNames = ['fast', 'deep', 'embedding', 'subagent'];

  String? operator [](String role) => switch (role) {
        'fast' => fast,
        'deep' => deep,
        'embedding' => embedding,
        'subagent' => subagent,
        _ => null,
      };

  factory RoleAssignments.fromJson(Map<String, dynamic> json) => RoleAssignments(
        fast: json['fast'] as String,
        deep: json['deep'] as String,
        embedding: json['embedding'] as String?,
        subagent: json['subagent'] as String?,
      );
}

abstract interface class RequestReply {
  String get requestId;
}

class ModelsProvidersResponse extends ServerMessage implements RequestReply {
  const ModelsProvidersResponse({required this.requestId, required this.providers});

  @override
  final String requestId;
  final List<ProviderInfo> providers;

  factory ModelsProvidersResponse.fromJson(Map<String, dynamic> json) => ModelsProvidersResponse(
        requestId: json['requestId'] as String,
        providers: [for (final p in json['providers'] as List<dynamic>? ?? const []) ProviderInfo.fromJson(p as Map<String, dynamic>)],
      );
}

class ModelsListResponse extends ServerMessage implements RequestReply {
  const ModelsListResponse({required this.requestId, required this.models, this.refreshed = false, this.errors = const {}});

  @override
  final String requestId;
  final List<ModelInfo> models;
  final bool refreshed;

  final Map<String, String> errors;

  factory ModelsListResponse.fromJson(Map<String, dynamic> json) => ModelsListResponse(
        requestId: json['requestId'] as String,
        models: [for (final m in json['models'] as List<dynamic>? ?? const []) ModelInfo.fromJson(m as Map<String, dynamic>)],
        refreshed: json['refreshed'] as bool? ?? false,
        errors: {
          for (final e in json['errors'] as List<dynamic>? ?? const [])
            if (e is Map<String, dynamic>) e['provider'].toString(): e['error'].toString(),
        },
      );
}

class ModelsRolesResponse extends ServerMessage implements RequestReply {
  const ModelsRolesResponse({required this.requestId, required this.roles, this.canEdit = false});

  @override
  final String requestId;
  final RoleAssignments roles;
  final bool canEdit;

  factory ModelsRolesResponse.fromJson(Map<String, dynamic> json) => ModelsRolesResponse(
        requestId: json['requestId'] as String,
        roles: RoleAssignments.fromJson(json['roles'] as Map<String, dynamic>),
        canEdit: json['canEdit'] as bool? ?? false,
      );
}

class ModelSelectResponse extends ServerMessage implements RequestReply {
  const ModelSelectResponse({required this.requestId, required this.ok, this.sessionId, this.model, this.error});

  @override
  final String requestId;
  final bool ok;
  final String? sessionId;
  final String? model;
  final String? error;

  factory ModelSelectResponse.fromJson(Map<String, dynamic> json) => ModelSelectResponse(
        requestId: json['requestId'] as String,
        ok: json['ok'] as bool? ?? false,
        sessionId: json['sessionId'] as String?,
        model: json['model'] as String?,
        error: json['error'] as String?,
      );
}

class ModelsSetRoleResponse extends ServerMessage implements RequestReply {
  const ModelsSetRoleResponse({required this.requestId, required this.ok, this.roles, this.restartRequired = false, this.error, this.code});

  @override
  final String requestId;
  final bool ok;
  final RoleAssignments? roles;
  final bool restartRequired;
  final String? error;
  final String? code;

  factory ModelsSetRoleResponse.fromJson(Map<String, dynamic> json) => ModelsSetRoleResponse(
        requestId: json['requestId'] as String,
        ok: json['ok'] as bool? ?? false,
        roles: json['roles'] is Map<String, dynamic> ? RoleAssignments.fromJson(json['roles'] as Map<String, dynamic>) : null,
        restartRequired: json['restartRequired'] as bool? ?? false,
        error: json['error'] as String?,
        code: json['code'] as String?,
      );
}

class ModelsRequests {
  static Map<String, dynamic> providers(String id, {bool refresh = false}) =>
      {'type': 'models_providers', 'id': id, 'refresh': ?(refresh ? true : null)};
  static Map<String, dynamic> list(String id, {String? provider, bool refresh = false}) =>
      {'type': 'models_list', 'id': id, 'provider': ?provider, 'refresh': ?(refresh ? true : null)};
  static Map<String, dynamic> roles(String id) => {'type': 'models_roles', 'id': id};
  static Map<String, dynamic> select(String id, {String? sessionId, String? model}) =>
      {'type': 'model_select', 'id': id, 'sessionId': ?sessionId, 'model': ?model};
  static Map<String, dynamic> setRole(String id, String role, String? model) =>
      {'type': 'models_set_role', 'id': id, 'role': role, 'model': model};
  static Map<String, dynamic> subagentList(String id, {String? status, int? limit}) =>
      {'type': 'subagent_list', 'id': id, 'status': ?status, 'limit': ?limit};
  static Map<String, dynamic> subagentCancel(String id, String runId) =>
      {'type': 'subagent_cancel', 'id': id, 'runId': runId};
}


enum SubagentStatus {
  queued,
  running,
  succeeded,
  failed,
  cancelled,
  timeout;

  bool get isActive => this == queued || this == running;

  static SubagentStatus parse(Object? v) => SubagentStatus.values.asNameMap()[v] ?? SubagentStatus.running;
}

class SubagentEvent extends ServerMessage {
  const SubagentEvent({
    required this.event,
    required this.runId,
    required this.agent,
    required this.status,
    this.parentRunId,
    this.mode = 'background',
    this.depth = 0,
    this.model,
    this.delta,
    this.tool,
    this.success,
    this.step,
    this.error,
    this.result,
    this.durationMs,
    this.timestamp,
  });

  final String event;
  final String runId;
  final String? parentRunId;
  final String agent;
  final String mode;
  final int depth;
  final SubagentStatus status;
  final String? model;
  final String? delta;
  final String? tool;
  final bool? success;
  final int? step;
  final String? error;
  final String? result;
  final int? durationMs;
  final int? timestamp;

  factory SubagentEvent.fromJson(Map<String, dynamic> json) => SubagentEvent(
        event: json['event'] as String? ?? 'progress',
        runId: json['runId'] as String,
        parentRunId: json['parentRunId'] as String?,
        agent: json['agent'] as String? ?? 'default',
        mode: json['mode'] as String? ?? 'background',
        depth: (json['depth'] as num?)?.toInt() ?? 0,
        status: SubagentStatus.parse(json['status']),
        model: json['model'] as String?,
        delta: json['delta'] as String?,
        tool: json['tool'] as String?,
        success: json['success'] as bool?,
        step: (json['step'] as num?)?.toInt(),
        error: json['error'] as String?,
        result: json['result'] as String?,
        durationMs: (json['durationMs'] as num?)?.toInt(),
        timestamp: (json['timestamp'] as num?)?.toInt(),
      );
}

class SubagentRunSummary {
  const SubagentRunSummary({
    required this.runId,
    required this.agent,
    required this.status,
    required this.task,
    required this.createdAt,
    this.parentRunId,
    this.mode = 'background',
    this.model,
    this.result,
    this.error,
    this.startedAt,
    this.finishedAt,
  });

  final String runId;
  final String? parentRunId;
  final String agent;
  final SubagentStatus status;
  final String mode;
  final String? model;
  final String task;
  final String? result;
  final String? error;
  final int createdAt;
  final int? startedAt;
  final int? finishedAt;

  factory SubagentRunSummary.fromJson(Map<String, dynamic> json) => SubagentRunSummary(
        runId: json['runId'] as String,
        parentRunId: json['parentRunId'] as String?,
        agent: json['agent'] as String? ?? 'default',
        status: SubagentStatus.parse(json['status']),
        mode: json['mode'] as String? ?? 'background',
        model: json['model'] as String?,
        task: json['task'] as String? ?? '',
        result: json['result'] as String?,
        error: json['error'] as String?,
        createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
        startedAt: (json['startedAt'] as num?)?.toInt(),
        finishedAt: (json['finishedAt'] as num?)?.toInt(),
      );
}

class SubagentListResponse extends ServerMessage implements RequestReply {
  const SubagentListResponse({required this.requestId, required this.runs});

  @override
  final String requestId;
  final List<SubagentRunSummary> runs;

  factory SubagentListResponse.fromJson(Map<String, dynamic> json) => SubagentListResponse(
        requestId: json['requestId'] as String,
        runs: [for (final r in json['runs'] as List<dynamic>? ?? const []) SubagentRunSummary.fromJson(r as Map<String, dynamic>)],
      );
}

class SessionSummary {
  const SessionSummary({
    required this.sessionId,
    required this.title,
    required this.createdAt,
    required this.updatedAt,
    required this.messageCount,
    this.preview = '',
    this.model,
  });

  final String sessionId;
  final String title;
  final int createdAt;
  final int updatedAt;
  final int messageCount;
  final String preview;
  final String? model;

  SessionSummary copyWith({String? title, int? updatedAt, int? messageCount, String? preview, String? model}) => SessionSummary(
        sessionId: sessionId,
        title: title ?? this.title,
        createdAt: createdAt,
        updatedAt: updatedAt ?? this.updatedAt,
        messageCount: messageCount ?? this.messageCount,
        preview: preview ?? this.preview,
        model: model ?? this.model,
      );

  factory SessionSummary.fromJson(Map<String, dynamic> json) => SessionSummary(
        sessionId: json['sessionId'] as String,
        title: json['title'] as String? ?? '',
        createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
        updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
        messageCount: (json['messageCount'] as num?)?.toInt() ?? 0,
        preview: json['preview'] as String? ?? '',
        model: json['model'] as String?,
      );
}

class HistoryImage {
  const HistoryImage({required this.ref, required this.name, required this.mime});

  final String ref;
  final String name;
  final String mime;

  factory HistoryImage.fromJson(Map<String, dynamic> json) => HistoryImage(
        ref: json['ref'] as String,
        name: json['name'] as String? ?? 'image',
        mime: json['mime'] as String? ?? 'image/jpeg',
      );
}

class HistoryToolCall {
  const HistoryToolCall({this.id, required this.name, this.arguments = const {}});

  final String? id;
  final String name;
  final Map<String, dynamic> arguments;

  factory HistoryToolCall.fromJson(Map<String, dynamic> json) => HistoryToolCall(
        id: json['id'] as String?,
        name: json['name'] as String,
        arguments: (json['arguments'] as Map<String, dynamic>? ?? const {}),
      );
}

class HistoryMessage {
  const HistoryMessage({
    required this.seq,
    required this.role,
    required this.content,
    required this.createdAt,
    this.model,
    this.toolName,
    this.toolCallId,
    this.toolCalls = const [],
    this.images = const [],
  });

  final int seq;
  final String role;
  final String content;
  final int createdAt;
  final String? model;
  final String? toolName;
  final String? toolCallId;
  final List<HistoryToolCall> toolCalls;
  final List<HistoryImage> images;

  factory HistoryMessage.fromJson(Map<String, dynamic> json) {
    final images = [
      for (final i in json['images'] as List<dynamic>? ?? const []) HistoryImage.fromJson(i as Map<String, dynamic>),
    ];
    final legacyRef = json['imageRef'] as String?;
    return HistoryMessage(
      seq: (json['seq'] as num).toInt(),
      role: json['role'] as String,
      content: json['content'] as String? ?? '',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      model: json['model'] as String?,
      toolName: json['toolName'] as String?,
      toolCallId: json['toolCallId'] as String?,
      toolCalls: [
        for (final c in json['toolCalls'] as List<dynamic>? ?? const []) HistoryToolCall.fromJson(c as Map<String, dynamic>),
      ],
      images: images.isEmpty && legacyRef != null ? [HistoryImage(ref: legacyRef, name: 'image', mime: 'image/jpeg')] : images,
    );
  }
}

class SessionsListResponse extends ServerMessage implements RequestReply {
  const SessionsListResponse({required this.requestId, required this.sessions, this.nextCursor});

  @override
  final String requestId;
  final List<SessionSummary> sessions;
  final String? nextCursor;

  factory SessionsListResponse.fromJson(Map<String, dynamic> json) => SessionsListResponse(
        requestId: json['requestId'] as String,
        sessions: [for (final s in json['sessions'] as List<dynamic>? ?? const []) SessionSummary.fromJson(s as Map<String, dynamic>)],
        nextCursor: json['nextCursor'] as String?,
      );
}

class HistoryResponse extends ServerMessage implements RequestReply {
  const HistoryResponse({required this.requestId, required this.sessionId, required this.messages, this.nextCursor, this.model});

  @override
  final String requestId;
  final String sessionId;
  final List<HistoryMessage> messages;
  final String? nextCursor;
  final String? model;

  factory HistoryResponse.fromJson(Map<String, dynamic> json) => HistoryResponse(
        requestId: json['requestId'] as String,
        sessionId: json['sessionId'] as String,
        messages: [for (final m in json['messages'] as List<dynamic>? ?? const []) HistoryMessage.fromJson(m as Map<String, dynamic>)],
        nextCursor: json['nextCursor'] as String?,
        model: json['model'] as String?,
      );
}

class SessionRenameResponse extends ServerMessage implements RequestReply {
  const SessionRenameResponse({required this.requestId, required this.sessionId, required this.title});

  @override
  final String requestId;
  final String sessionId;
  final String title;

  factory SessionRenameResponse.fromJson(Map<String, dynamic> json) => SessionRenameResponse(
        requestId: json['requestId'] as String,
        sessionId: json['sessionId'] as String,
        title: json['title'] as String,
      );
}

class SessionDeleteResponse extends ServerMessage implements RequestReply {
  const SessionDeleteResponse({required this.requestId, required this.sessionId});

  @override
  final String requestId;
  final String sessionId;

  factory SessionDeleteResponse.fromJson(Map<String, dynamic> json) => SessionDeleteResponse(
        requestId: json['requestId'] as String,
        sessionId: json['sessionId'] as String,
      );
}

class SessionUpdatedMessage extends ServerMessage {
  const SessionUpdatedMessage({required this.sessionId, required this.title, required this.updatedAt, required this.messageCount});

  final String sessionId;
  final String title;
  final int updatedAt;
  final int messageCount;

  factory SessionUpdatedMessage.fromJson(Map<String, dynamic> json) => SessionUpdatedMessage(
        sessionId: json['sessionId'] as String,
        title: json['title'] as String? ?? '',
        updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
        messageCount: (json['messageCount'] as num?)?.toInt() ?? 0,
      );
}

class SessionDeletedMessage extends ServerMessage {
  const SessionDeletedMessage({required this.sessionId});

  final String sessionId;

  factory SessionDeletedMessage.fromJson(Map<String, dynamic> json) => SessionDeletedMessage(sessionId: json['sessionId'] as String);
}

class ProactiveEntry {
  const ProactiveEntry({required this.id, required this.title, required this.firedAt, required this.status, required this.content, this.taskId});

  final String id;
  final String? taskId;
  final String title;
  final int firedAt;
  final String status;
  final String content;

  bool get failed => status == 'failed';

  factory ProactiveEntry.fromJson(Map<String, dynamic> json) => ProactiveEntry(
        id: json['id'] as String,
        taskId: json['taskId'] as String?,
        title: json['title'] as String? ?? '',
        firedAt: (json['firedAt'] as num?)?.toInt() ?? 0,
        status: json['status'] as String? ?? 'ok',
        content: json['content'] as String? ?? '',
      );
}

class ProactivePendingMessage extends ServerMessage {
  const ProactivePendingMessage({required this.messages});

  final List<ProactiveEntry> messages;

  factory ProactivePendingMessage.fromJson(Map<String, dynamic> json) => ProactivePendingMessage(
        messages: [for (final m in json['messages'] as List<dynamic>? ?? const []) ProactiveEntry.fromJson(m as Map<String, dynamic>)],
      );
}

class ProactiveMessage extends ServerMessage {
  const ProactiveMessage({required this.message});

  final ProactiveEntry message;

  factory ProactiveMessage.fromJson(Map<String, dynamic> json) =>
      ProactiveMessage(message: ProactiveEntry.fromJson(json['message'] as Map<String, dynamic>));
}

class SessionRequests {
  static Map<String, dynamic> list(String id, {String? before, int? limit, String? query}) => {
        'type': 'sessions_list',
        'id': id,
        'before': ?before,
        'limit': ?limit,
        if (query != null && query.trim().isNotEmpty) 'query': query.trim(),
      };
  static Map<String, dynamic> history(String id, String sessionId, {String? before, int? limit}) =>
      {'type': 'history_get', 'id': id, 'sessionId': sessionId, 'before': ?before, 'limit': ?limit};
  static Map<String, dynamic> rename(String id, String sessionId, String title) =>
      {'type': 'session_rename', 'id': id, 'sessionId': sessionId, 'title': title};
  static Map<String, dynamic> delete(String id, String sessionId) => {'type': 'session_delete', 'id': id, 'sessionId': sessionId};
  static Map<String, dynamic> proactiveAck(String id, List<String> ids) => {'type': 'proactive_ack', 'id': id, 'ids': ids};
}

class MemoryCounts {
  const MemoryCounts({this.total = 0, this.trusted = 0, this.untrusted = 0, this.pinned = 0, this.embedded = 0});

  final int total;
  final int trusted;
  final int untrusted;
  final int pinned;
  final int embedded;

  factory MemoryCounts.fromJson(Map<String, dynamic> json) => MemoryCounts(
        total: (json['total'] as num?)?.toInt() ?? 0,
        trusted: (json['trusted'] as num?)?.toInt() ?? 0,
        untrusted: (json['untrusted'] as num?)?.toInt() ?? 0,
        pinned: (json['pinned'] as num?)?.toInt() ?? 0,
        embedded: (json['embedded'] as num?)?.toInt() ?? 0,
      );
}

class DataStats {
  const DataStats({
    this.dbSizeBytes,
    this.memories = const MemoryCounts(),
    this.conversations = 0,
    this.messages = 0,
    this.compactions = 0,
    this.tasks = 0,
    this.events = 0,
    this.subagentRuns = 0,
  });

  final int? dbSizeBytes;
  final MemoryCounts memories;
  final int conversations;
  final int messages;
  final int compactions;
  final int tasks;
  final int events;
  final int subagentRuns;

  factory DataStats.fromJson(Map<String, dynamic> json) {
    final convo = json['conversations'] as Map<String, dynamic>? ?? const {};
    return DataStats(
      dbSizeBytes: (json['dbSizeBytes'] as num?)?.toInt(),
      memories: MemoryCounts.fromJson(json['memories'] as Map<String, dynamic>? ?? const {}),
      conversations: (convo['conversations'] as num?)?.toInt() ?? 0,
      messages: (convo['messages'] as num?)?.toInt() ?? 0,
      compactions: (convo['compactions'] as num?)?.toInt() ?? 0,
      tasks: (json['tasks'] as num?)?.toInt() ?? 0,
      events: (json['events'] as num?)?.toInt() ?? 0,
      subagentRuns: (json['subagentRuns'] as num?)?.toInt() ?? 0,
    );
  }
}

class DataStatsResponse extends ServerMessage implements RequestReply {
  const DataStatsResponse({required this.requestId, required this.stats});

  @override
  final String requestId;
  final DataStats stats;

  factory DataStatsResponse.fromJson(Map<String, dynamic> json) => DataStatsResponse(
        requestId: json['requestId'] as String,
        stats: DataStats.fromJson(json['stats'] as Map<String, dynamic>? ?? const {}),
      );
}

class MemoryItem {
  const MemoryItem({
    required this.id,
    required this.content,
    required this.type,
    required this.untrusted,
    required this.pinned,
    required this.createdAt,
    required this.updatedAt,
    this.source,
    this.tags = const [],
  });

  final String id;
  final String content;
  final String type;
  final String? source;
  final bool untrusted;
  final bool pinned;
  final List<String> tags;
  final int createdAt;
  final int updatedAt;

  factory MemoryItem.fromJson(Map<String, dynamic> json) => MemoryItem(
        id: json['id'] as String,
        content: json['content'] as String? ?? '',
        type: json['type'] as String? ?? 'note',
        source: json['source'] as String?,
        untrusted: json['untrusted'] as bool? ?? false,
        pinned: json['pinned'] as bool? ?? false,
        tags: [for (final t in json['tags'] as List<dynamic>? ?? const []) if (t is String) t],
        createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
        updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      );
}

class MemoriesListResponse extends ServerMessage implements RequestReply {
  const MemoriesListResponse({required this.requestId, required this.memories, required this.hasMore});

  @override
  final String requestId;
  final List<MemoryItem> memories;
  final bool hasMore;

  factory MemoriesListResponse.fromJson(Map<String, dynamic> json) => MemoriesListResponse(
        requestId: json['requestId'] as String,
        memories: [for (final m in json['memories'] as List<dynamic>? ?? const []) MemoryItem.fromJson(m as Map<String, dynamic>)],
        hasMore: json['hasMore'] as bool? ?? false,
      );
}

class MemoryDeleteResponse extends ServerMessage implements RequestReply {
  const MemoryDeleteResponse({required this.requestId, required this.memoryId, required this.deleted});

  @override
  final String requestId;
  final String memoryId;
  final bool deleted;

  factory MemoryDeleteResponse.fromJson(Map<String, dynamic> json) => MemoryDeleteResponse(
        requestId: json['requestId'] as String,
        memoryId: json['memoryId'] as String,
        deleted: json['deleted'] as bool? ?? false,
      );
}

class AgendaTask {
  const AgendaTask({
    required this.id,
    required this.instructions,
    required this.dueAt,
    required this.status,
    this.recurringEveryMs,
    this.lastError,
  });

  final String id;
  final String instructions;
  final int dueAt;
  final int? recurringEveryMs;
  final String status;
  final String? lastError;

  bool get failed => status == 'failed';

  factory AgendaTask.fromJson(Map<String, dynamic> json) => AgendaTask(
        id: json['id'] as String,
        instructions: json['instructions'] as String? ?? '',
        dueAt: (json['dueAt'] as num?)?.toInt() ?? 0,
        recurringEveryMs: (json['recurringEveryMs'] as num?)?.toInt(),
        status: json['status'] as String? ?? 'pending',
        lastError: json['lastError'] as String?,
      );
}

class AgendaEvent {
  const AgendaEvent({required this.id, required this.title, required this.startAt, this.location, this.endAt});

  final String id;
  final String title;
  final String? location;
  final int startAt;
  final int? endAt;

  factory AgendaEvent.fromJson(Map<String, dynamic> json) => AgendaEvent(
        id: json['id'] as String,
        title: json['title'] as String? ?? '',
        location: json['location'] as String?,
        startAt: (json['startAt'] as num?)?.toInt() ?? 0,
        endAt: (json['endAt'] as num?)?.toInt(),
      );
}

class AgendaResponse extends ServerMessage implements RequestReply {
  const AgendaResponse({required this.requestId, required this.tasks, required this.events});

  @override
  final String requestId;
  final List<AgendaTask> tasks;
  final List<AgendaEvent> events;

  factory AgendaResponse.fromJson(Map<String, dynamic> json) => AgendaResponse(
        requestId: json['requestId'] as String,
        tasks: [for (final t in json['tasks'] as List<dynamic>? ?? const []) AgendaTask.fromJson(t as Map<String, dynamic>)],
        events: [for (final e in json['events'] as List<dynamic>? ?? const []) AgendaEvent.fromJson(e as Map<String, dynamic>)],
      );
}

class WeatherResponse extends ServerMessage implements RequestReply {
  const WeatherResponse({
    required this.requestId,
    required this.location,
    required this.tempC,
    required this.feelsLikeC,
    required this.humidityPercent,
    required this.windKmph,
    required this.description,
  });

  @override
  final String requestId;
  final String location;
  final double tempC;
  final double feelsLikeC;
  final double humidityPercent;
  final double windKmph;
  final String description;

  factory WeatherResponse.fromJson(Map<String, dynamic> json) => WeatherResponse(
        requestId: json['requestId'] as String,
        location: json['location'] as String? ?? '',
        tempC: (json['tempC'] as num?)?.toDouble() ?? 0,
        feelsLikeC: (json['feelsLikeC'] as num?)?.toDouble() ?? 0,
        humidityPercent: (json['humidityPercent'] as num?)?.toDouble() ?? 0,
        windKmph: (json['windKmph'] as num?)?.toDouble() ?? 0,
        description: json['description'] as String? ?? '',
      );
}

class DataRequests {
  static Map<String, dynamic> stats(String id) => {'type': 'data_stats', 'id': id};
  static Map<String, dynamic> memories(String id, {String? query, bool pinnedOnly = false, int? limit, int? offset}) => {
        'type': 'memories_list',
        'id': id,
        if (query != null && query.trim().isNotEmpty) 'query': query.trim(),
        if (pinnedOnly) 'pinnedOnly': true,
        'limit': ?limit,
        'offset': ?offset,
      };
  static Map<String, dynamic> deleteMemory(String id, String memoryId) => {'type': 'memory_delete', 'id': id, 'memoryId': memoryId};
  static Map<String, dynamic> agenda(String id, {int? horizonHours}) => {'type': 'agenda_get', 'id': id, 'horizonHours': ?horizonHours};
  static Map<String, dynamic> weather(String id, {String? location}) =>
      {'type': 'weather_get', 'id': id, if (location != null && location.trim().isNotEmpty) 'location': location.trim()};
}

class ServerRequestError implements Exception {
  const ServerRequestError(this.code, this.message);

  final String code;
  final String message;

  @override
  String toString() => message;
}

class AlertFrame extends ServerMessage {
  const AlertFrame(this.alert);

  final AlertItem alert;

  factory AlertFrame.fromJson(Map<String, dynamic> json) => AlertFrame(AlertItem.fromJson(json));
}

class AlertPendingFrame extends ServerMessage {
  const AlertPendingFrame(this.alerts);

  final List<AlertItem> alerts;

  factory AlertPendingFrame.fromJson(Map<String, dynamic> json) => AlertPendingFrame([
        for (final a in (json['alerts'] as List<dynamic>? ?? const [])) AlertItem.fromJson(a as Map<String, dynamic>),
      ]);
}

class AlertUpdateFrame extends ServerMessage {
  const AlertUpdateFrame({required this.id, required this.status, this.title, this.body, this.urgency});

  final String id;
  final AlertStatus status;
  final String? title;
  final String? body;
  final int? urgency;

  factory AlertUpdateFrame.fromJson(Map<String, dynamic> json) => AlertUpdateFrame(
        id: json['id'] as String,
        status: AlertStatus.parse(json['state'] as String?),
        title: json['title'] as String?,
        body: json['body'] as String?,
        urgency: (json['urgency'] as num?)?.toInt(),
      );
}

class DigestFrame extends ServerMessage {
  const DigestFrame(this.digest);

  final DigestData digest;

  factory DigestFrame.fromJson(Map<String, dynamic> json) => DigestFrame(DigestData.fromJson(json));
}

/// A frame with a `type` this client does not know (e.g. from a newer server).
/// Ignored by the app instead of being reported as an error.
class UnknownMessage extends ServerMessage {
  const UnknownMessage({required this.type});

  final String? type;
}

sealed class ServerMessage {
  const ServerMessage();

  static ServerMessage fromRaw(String raw) {
    final dynamic decoded;
    try {
      decoded = jsonDecode(raw);
    } catch (_) {
      throw const FormatException('Invalid server JSON frame');
    }
    if (decoded is! Map<String, dynamic>) {
      throw const FormatException('Server frame is not a JSON object');
    }
    try {
      return fromJson(decoded);
    } on TypeError catch (e) {
      // A field had an unexpected type/null; report it like any malformed frame.
      throw FormatException('Malformed ${decoded['type']} frame: $e');
    }
  }

  static ServerMessage fromJson(Map<String, dynamic> json) {
    return switch (json['type']) {
      'token' => TokenMessage.fromJson(json),
      'stream_end' => StreamEndMessage.fromJson(json),
      'status' => StatusMessage.fromJson(json),
      'tool_call' => ToolCallMessage.fromJson(json),
      'tool_result' => ToolResultMessage.fromJson(json),
      'control_revoke' => ControlRevokeMessage.fromJson(json),
      'control_state' => ControlStateMessage.fromJson(json),
      'audit_sync_ack' => AuditSyncAckMessage.fromJson(json),
      'voice' => VoiceResponseMessage.fromJson(json),
      'error' => JarvisError.fromJson(json),
      'pong' => PongMessage.fromJson(json),
      'config_response' => ConfigResponseMessage.fromJson(json),
      'google_account_status' => GoogleAccountStatusMessage.fromJson(json),
      'connected' => ConnectedMessage.fromJson(json),
      'models_providers_response' => ModelsProvidersResponse.fromJson(json),
      'models_list_response' => ModelsListResponse.fromJson(json),
      'models_roles_response' => ModelsRolesResponse.fromJson(json),
      'model_select_response' => ModelSelectResponse.fromJson(json),
      'models_set_role_response' => ModelsSetRoleResponse.fromJson(json),
      'subagent_list_response' => SubagentListResponse.fromJson(json),
      'sessions_list_result' => SessionsListResponse.fromJson(json),
      'history_result' => HistoryResponse.fromJson(json),
      'session_rename_result' => SessionRenameResponse.fromJson(json),
      'session_delete_result' => SessionDeleteResponse.fromJson(json),
      'session_updated' => SessionUpdatedMessage.fromJson(json),
      'session_deleted' => SessionDeletedMessage.fromJson(json),
      'data_stats_response' => DataStatsResponse.fromJson(json),
      'memories_list_response' => MemoriesListResponse.fromJson(json),
      'memory_delete_response' => MemoryDeleteResponse.fromJson(json),
      'agenda_response' => AgendaResponse.fromJson(json),
      'weather_response' => WeatherResponse.fromJson(json),
      'alert' => AlertFrame.fromJson(json),
      'alert_pending' => AlertPendingFrame.fromJson(json),
      'alert_update' => AlertUpdateFrame.fromJson(json),
      'digest' => DigestFrame.fromJson(json),
      'proactive_pending' => ProactivePendingMessage.fromJson(json),
      'proactive_message' => ProactiveMessage.fromJson(json),
      'subagent_event' when (json['v'] as num? ?? 1) > 1 => const UnknownMessage(type: 'subagent_event'),
      'subagent_event' => SubagentEvent.fromJson(json),
      final type => UnknownMessage(type: type is String ? type : null),
    };
  }
}