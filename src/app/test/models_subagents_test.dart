import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/chat/chat_controller.dart';
import 'package:jarvis/models/models_controller.dart';
import 'package:jarvis/protocol/jarvis_protocol.dart';
import 'package:jarvis/services/ws/connection_controller.dart';
import 'package:jarvis/subagents/subagent_controller.dart';
import 'package:jarvis/ui/chat/composer.dart';
import 'package:jarvis/ui/models/model_picker.dart';
import 'package:jarvis/ui/subagents/subagent_card.dart';
import 'package:jarvis/ui/subagents/subagents_sheet.dart';
import 'package:jarvis/ui/settings_sheet.dart';

import 'support/harness.dart';

Map<String, dynamic> frame(Map<String, dynamic> m) => m;
ServerMessage parse(Map<String, dynamic> m) => ServerMessage.fromRaw(jsonEncode(m));

const _providers = [
  ProviderInfo(id: 'claude', type: 'anthropic', enabled: true, isDefault: true, keyConfigured: true, health: ProviderHealth(state: ProviderHealthState.ok, latencyMs: 120, modelCount: 3)),
  ProviderInfo(id: 'local', type: 'openai-compatible', enabled: true, health: ProviderHealth(state: ProviderHealthState.down, error: 'connect ECONNREFUSED')),
  ProviderInfo(id: 'off', type: 'openai', enabled: false, health: ProviderHealth(state: ProviderHealthState.disabled)),
];
const _models = [
  ModelInfo(ref: 'claude/claude-sonnet-5-5', provider: 'claude', model: 'claude-sonnet-5-5', alias: 'sonnet', contextWindow: 200000, capabilities: ['chat', 'tools', 'vision']),
  ModelInfo(ref: 'claude/claude-opus-5-5', provider: 'claude', model: 'claude-opus-5-5', discovered: true),
  ModelInfo(ref: 'local/llama3.2', provider: 'local', model: 'llama3.2', contextWindow: 128000),
  ModelInfo(ref: 'local/nomic-embed-text', provider: 'local', model: 'nomic-embed-text', kind: 'embedding'),
];

/// Connection that records frames and answers requests from [handler]; no sockets.
class ApiConnection extends ConnectionController {
  ApiConnection({this.features = const {'models', 'subagents'}, this.handler});
  final Set<String> features;
  final ServerMessage Function(Map<String, dynamic> frame)? handler;
  final sentFrames = <Map<String, dynamic>>[];
  final chats = <Map<String, Object?>>[];
  final controller = StreamController<ServerMessage>.broadcast();

  @override
  ConnectionState build() => ConnectionState(status: ConnectionStatus.connected, hasConnectedOnce: true, features: features);

  @override
  Stream<ServerMessage> get messages => controller.stream;

  @override
  Future<T> request<T extends ServerMessage>(Map<String, dynamic> frame, {Duration timeout = const Duration(seconds: 10)}) async {
    sentFrames.add(frame);
    final h = handler;
    if (h == null) throw StateError('The server did not answer.');
    final reply = h(frame);
    if (reply is! T) throw StateError('Unexpected reply');
    return reply;
  }

  @override
  bool sendFrame(Map<String, dynamic> frame) {
    sentFrames.add(frame);
    return true;
  }

  @override
  Future<Object?> requestConfig(String key, {Duration timeout = const Duration(seconds: 10)}) async {
    if (key == 'models') return [{'name': 'llama3.2'}, {'name': 'mistral:latest'}];
    return null;
  }

  @override
  void sendConfigGet(String key) {}

  @override
  bool sendChat({required String id, required String content, String? sessionId, String? model, bool stream = true, bool voice = false}) {
    chats.add({'content': content, 'model': model, 'sessionId': sessionId});
    return true;
  }
}

ServerMessage defaultHandler(Map<String, dynamic> f, {bool canEdit = true, bool failRole = false, bool rejectModel = false}) {
  final id = f['id'] as String;
  switch (f['type']) {
    case 'models_providers':
      return ModelsProvidersResponse(requestId: id, providers: _providers);
    case 'models_list':
      return ModelsListResponse(requestId: id, models: _models);
    case 'models_roles':
      return ModelsRolesResponse(requestId: id, roles: const RoleAssignments(fast: 'claude/claude-sonnet-5-5', deep: 'claude/claude-opus-5-5'), canEdit: canEdit);
    case 'model_select':
      return rejectModel
          ? ModelSelectResponse(requestId: id, ok: false, error: 'model "x" is not configured')
          : ModelSelectResponse(requestId: id, ok: true, model: f['model'] as String?);
    case 'models_set_role':
      return failRole
          ? ModelsSetRoleResponse(requestId: id, ok: false, error: 'Changing model roles requires config:write and models:switch.')
          : ModelsSetRoleResponse(requestId: id, ok: true, roles: RoleAssignments(fast: f['model'] as String, deep: 'claude/claude-opus-5-5'));
    case 'subagent_list':
      return SubagentListResponse(requestId: id, runs: [
        const SubagentRunSummary(runId: 'r1', agent: 'researcher', status: SubagentStatus.succeeded, task: 'find things', result: 'Found 3 things', createdAt: 1000, startedAt: 1000, finishedAt: 5000),
        const SubagentRunSummary(runId: 'r2', agent: 'developer', status: SubagentStatus.failed, task: 'build', error: 'boom', createdAt: 2000),
        const SubagentRunSummary(runId: 'r3', agent: 'analyst', status: SubagentStatus.running, task: 'crunch', createdAt: 3000, startedAt: 3000),
      ]);
  }
  throw StateError('unhandled ${f['type']}');
}

Future<ProviderContainer> pumpWith(WidgetTester tester, Widget home, ApiConnection conn, {Size size = const Size(412, 900)}) async {
  setSurface(tester, size);
  final chat = ChatState(online: true, messages: const []);
  await tester.pumpWidget(harnessApp(home, [
    connectionControllerProvider.overrideWith(() => conn),
    chatControllerProvider.overrideWith(() => FakeChat(chat)),
  ]));
  await tester.pump(const Duration(milliseconds: 300));
  return ProviderScope.containerOf(tester.element(find.byType(Scaffold).first));
}

void main() {
  group('protocol parsing', () {
    test('models responses', () {
      final p = parse({
        'type': 'models_providers_response', 'id': 'a', 'requestId': 'q',
        'providers': [
          {'id': 'claude', 'type': 'anthropic', 'enabled': true, 'isDefault': true, 'keyConfigured': true, 'endpoint': 'https://api.anthropic.com', 'health': {'state': 'ok', 'latencyMs': 90}},
          {'id': 'x', 'type': 'openai', 'enabled': false, 'health': {'state': 'weird'}},
        ],
      }) as ModelsProvidersResponse;
      expect(p.requestId, 'q');
      expect(p.providers.first.health.state, ProviderHealthState.ok);
      expect(p.providers.first.keyConfigured, true);
      expect(p.providers.last.health.state, ProviderHealthState.unknown);

      final l = parse({
        'type': 'models_list_response', 'id': 'a', 'requestId': 'q', 'refreshed': true,
        'models': [
          {'ref': 'claude/x', 'provider': 'claude', 'model': 'x', 'displayName': 'X', 'contextWindow': 200000, 'capabilities': ['chat', 'tools'], 'kind': 'chat', 'source': 'discovered'},
        ],
        'errors': [{'provider': 'local', 'error': 'timed out'}],
      }) as ModelsListResponse;
      expect(l.models.single.contextWindow, 200000);
      expect(l.models.single.discovered, true);
      expect(l.errors, {'local': 'timed out'});

      final r = parse({'type': 'models_roles_response', 'id': 'a', 'requestId': 'q', 'roles': {'fast': 'a/b', 'deep': 'a/c', 'subagent': 'a/d'}, 'canEdit': true}) as ModelsRolesResponse;
      expect(r.roles['subagent'], 'a/d');
      expect(r.roles['embedding'], isNull);
      expect(r.canEdit, true);

      final s = parse({'type': 'models_set_role_response', 'id': 'a', 'requestId': 'q', 'ok': false, 'restartRequired': false, 'code': 'PERMISSION_DENIED', 'error': 'no'}) as ModelsSetRoleResponse;
      expect(s.ok, false);
      expect(s.code, 'PERMISSION_DENIED');
      final sel = parse({'type': 'model_select_response', 'id': 'a', 'requestId': 'q', 'ok': true, 'model': 'a/b'}) as ModelSelectResponse;
      expect(sel.model, 'a/b');
    });

    test('connected features are optional', () {
      final old = parse({'type': 'connected', 'clientId': 'c', 'serverTime': 1}) as ConnectedMessage;
      expect(old.features, isEmpty);
      final now = parse({'type': 'connected', 'clientId': 'c', 'serverTime': 1, 'features': ['models', 'subagents', 7]}) as ConnectedMessage;
      expect(now.features, {'models', 'subagents'});
    });

    test('subagent events, list, unknown versions, legacy run ids', () {
      final e = parse({
        'type': 'subagent_event', 'id': 'i', 'v': 1, 'event': 'progress', 'runId': 'r', 'agent': 'researcher',
        'mode': 'background', 'depth': 0, 'status': 'running', 'delta': 'hel', 'step': 2, 'timestamp': 5, 'somethingNew': true,
      }) as SubagentEvent;
      expect(e.status, SubagentStatus.running);
      expect(e.delta, 'hel');
      expect(parse({'type': 'subagent_event', 'id': 'i', 'v': 2, 'event': 'x', 'runId': 'r', 'agent': 'a', 'status': 'running'}), isA<UnknownMessage>());
      final l = parse({
        'type': 'subagent_list_response', 'id': 'i', 'requestId': 'q',
        'runs': [{'runId': 'r', 'agent': 'a', 'status': 'timeout', 'mode': 'sync', 'task': 't', 'createdAt': 1, 'usage': {'promptTokens': 1, 'completionTokens': 2}}],
      }) as SubagentListResponse;
      expect(l.runs.single.status, SubagentStatus.timeout);
      final t = parse({'type': 'token', 'id': 'i', 'content': 'x', 'requestId': 'q', 'subagent': true, 'subagentRunId': 'r'}) as TokenMessage;
      expect(t.subagentRunId, 'r');
      expect(parse({'type': 'brand_new_message', 'id': 'i'}), isA<UnknownMessage>());
    });

    test('client frames never carry a secret field', () {
      for (final f in [
        ModelsRequests.providers('1', refresh: true),
        ModelsRequests.list('1', provider: 'p'),
        ModelsRequests.roles('1'),
        ModelsRequests.select('1', sessionId: 's', model: 'a/b'),
        ModelsRequests.setRole('1', 'fast', 'a/b'),
      ]) {
        expect(jsonEncode(f).toLowerCase(), isNot(contains('key')));
      }
      expect(ModelsRequests.select('1'), {'type': 'model_select', 'id': '1'});
    });
  });

  group('SubagentController', () {
    SubagentEvent ev(String event, SubagentStatus st, {String? delta, String? result, String? error, int? ts, String? tool, int? dur}) => SubagentEvent(
        event: event, runId: 'r', agent: 'researcher', status: st, delta: delta, result: result, error: error, tool: tool, durationMs: dur, timestamp: ts ?? 1000);

    test('tracks lifecycle, streams progress and records the result', () {
      final c = ProviderContainer();
      addTearDown(c.dispose);
      final n = c.read(subagentControllerProvider.notifier);
      expect(n.onEvent(ev('queued', SubagentStatus.queued)), true);
      expect(n.onEvent(ev('started', SubagentStatus.running, ts: 2000)), false);
      n.onEvent(ev('progress', SubagentStatus.running, delta: 'Hel'));
      n.onEvent(ev('progress', SubagentStatus.running, delta: 'lo'));
      n.onEvent(ev('tool_call', SubagentStatus.running, tool: 'web_search'));
      var run = c.read(subagentControllerProvider).runs['r']!;
      expect(run.progress, 'Hello');
      expect(run.currentTool, 'web_search');
      expect(run.isActive, true);
      expect(c.read(subagentControllerProvider).activeCount, 1);
      n.onEvent(ev('completed', SubagentStatus.succeeded, result: 'done!', ts: 6000, dur: 4000));
      run = c.read(subagentControllerProvider).runs['r']!;
      expect(run.status, SubagentStatus.succeeded);
      expect(run.result, 'done!');
      expect(run.currentTool, isNull);
      expect(run.elapsed(DateTime.now()), const Duration(seconds: 4));
      expect(c.read(subagentControllerProvider).activeCount, 0);
    });

    test('progress is capped and elapsed ticks while running', () {
      final c = ProviderContainer();
      addTearDown(c.dispose);
      final n = c.read(subagentControllerProvider.notifier);
      n.onEvent(ev('started', SubagentStatus.running, ts: 1000));
      n.onEvent(ev('progress', SubagentStatus.running, delta: 'x' * 10000));
      final run = c.read(subagentControllerProvider).runs['r']!;
      expect(run.progress.length, SubagentRun.progressLimit);
      expect(run.elapsed(DateTime.fromMillisecondsSinceEpoch(8000)), const Duration(seconds: 7));
    });

    test('merge keeps fresher live state and adds history, newest first', () {
      final c = ProviderContainer();
      addTearDown(c.dispose);
      final n = c.read(subagentControllerProvider.notifier);
      n.onEvent(ev('progress', SubagentStatus.running, delta: 'live', ts: 9000));
      n.merge(const [
        SubagentRunSummary(runId: 'r', agent: 'researcher', status: SubagentStatus.running, task: 'live task', createdAt: 9000),
        SubagentRunSummary(runId: 'old', agent: 'a', status: SubagentStatus.failed, task: 't', error: 'e', createdAt: 100),
      ]);
      final s = c.read(subagentControllerProvider);
      expect(s.runs['r']!.progress, 'live');
      expect(s.runs['old']!.error, 'e');
      expect(s.order, ['r', 'old']);
    });

    test('elapsed text formatting', () {
      expect(formatElapsed(const Duration(milliseconds: 400)), '0.4s');
      expect(formatElapsed(const Duration(seconds: 12)), '12s');
      expect(formatElapsed(const Duration(seconds: 65)), '1m 05s');
    });
  });

  group('ChatController + subagents / model', () {
    test('subagent events create one card, legacy frames are ignored, nested runs get no card', () async {
      final conn = ApiConnection();
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      c.read(chatControllerProvider);
      SubagentEvent e(String ev, {String run = 'r1', int depth = 0}) =>
          SubagentEvent(event: ev, runId: run, agent: 'researcher', status: SubagentStatus.running, depth: depth, timestamp: 1);
      conn.controller.add(e('queued'));
      conn.controller.add(e('started'));
      conn.controller.add(e('queued', run: 'child', depth: 1));
      conn.controller.add(const TokenMessage(id: 'x', content: 'legacy', requestId: 'r1', kind: TokenKind.assistant, proactive: true, subagent: true, subagentRunId: 'r1'));
      conn.controller.add(const StreamEndMessage(id: 'y', requestId: 'r1', fullResponse: 'legacy report', model: 'm', subagent: true, subagentRunId: 'r1'));
      await Future<void>.delayed(Duration.zero);
      final msgs = c.read(chatControllerProvider).messages;
      expect(msgs.length, 1);
      expect(msgs.single.subagentRunId, 'r1');
      expect(c.read(subagentControllerProvider).runs.keys, containsAll(['r1', 'child']));
    });

    test('model precedence: explicit > conversation > default; reset clears the conversation model', () async {
      final conn = ApiConnection();
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      final chat = c.read(chatControllerProvider.notifier);
      await chat.send('one');
      expect(conn.chats.last['model'], isNull);
      chat.cancel(); // clears the "still answering" guard
      chat.setModel('claude/claude-opus-5-5');
      await chat.send('two');
      expect(conn.chats.last['model'], 'claude/claude-opus-5-5');
      chat.cancel();
      await chat.send('three', model: 'local/llama3.2');
      expect(conn.chats.last['model'], 'local/llama3.2');
      chat.cancel();
      await chat.reset();
      expect(c.read(chatControllerProvider).model, isNull);
      chat.setModel('  ');
      expect(c.read(chatControllerProvider).model, isNull);
    });
  });

  group('ModelsController', () {
    test('loads providers, models and roles; no secret fields exist on the models', () async {
      final conn = ApiConnection(handler: defaultHandler);
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      expect(c.read(modelsControllerProvider).supported, true);
      await c.read(modelsControllerProvider.notifier).refresh(live: true);
      final s = c.read(modelsControllerProvider);
      expect(s.providers.length, 3);
      expect(s.chatModelsByProvider.keys, ['claude', 'local']);
      expect(s.chatModelsByProvider['local']!.map((m) => m.model), ['llama3.2']);
      expect(s.roles!.fast, 'claude/claude-sonnet-5-5');
      expect(s.canEdit, true);
      expect(conn.sentFrames.first['refresh'], true);
    });

    test('older server: falls back to the legacy model list and accepts typed names', () async {
      final conn = ApiConnection(features: const {});
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      final n = c.read(modelsControllerProvider.notifier);
      expect(c.read(modelsControllerProvider).supported, false);
      await n.refresh();
      expect(c.read(modelsControllerProvider).models.map((m) => m.ref), ['llama3.2', 'mistral:latest']);
      expect(conn.sentFrames, isEmpty); // never sends a frame an old server would reject
      expect(await n.validateSelection('my-model'), 'my-model');
      expect(await n.validateSelection(null), isNull);
    });

    test('validateSelection surfaces server rejections; setRole reports permission errors', () async {
      final conn = ApiConnection(handler: (f) => defaultHandler(f, rejectModel: true, failRole: true));
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      final n = c.read(modelsControllerProvider.notifier);
      await expectLater(n.validateSelection('x'), throwsA(isA<StateError>()));
      expect(await n.setRole('fast', 'local/llama3.2'), contains('config:write'));
    });

    test('setRole success updates roles', () async {
      final conn = ApiConnection(handler: defaultHandler);
      final c = ProviderContainer(overrides: [connectionControllerProvider.overrideWith(() => conn)]);
      addTearDown(c.dispose);
      final n = c.read(modelsControllerProvider.notifier);
      expect(await n.setRole('fast', 'local/llama3.2'), isNull);
      expect(c.read(modelsControllerProvider).roles!.fast, 'local/llama3.2');
    });
  });

  group('model picker', () {
    test('filterModels matches name, alias, ref and provider', () {
      expect(filterModels(_models, 'sonnet').map((m) => m.model), ['claude-sonnet-5-5']);
      expect(filterModels(_models, 'LOCAL').length, 2);
      expect(filterModels(_models, 'opus').single.model, 'claude-opus-5-5');
      expect(filterModels(_models, '').length, 4);
      expect(formatContext(200000), '200k ctx');
      expect(formatContext(1000000), '1M ctx');
    });

    testWidgets('groups by provider, shows context + capabilities, searches and returns the ref', (tester) async {
      final conn = ApiConnection(handler: defaultHandler);
      ModelChoice? picked;
      await pumpWith(tester, Scaffold(body: Builder(builder: (context) => TextButton(onPressed: () async => picked = await showModelPicker(context, current: null), child: const Text('open')))), conn);
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.text('CLAUDE'), findsOneWidget);
      expect(find.text('LOCAL'), findsOneWidget);
      expect(find.textContaining('200k ctx'), findsOneWidget);
      expect(find.textContaining('vision'), findsOneWidget);
      expect(find.text('nomic-embed-text'), findsNothing); // embedding models are not chat choices
      expect(find.byKey(const ValueKey('model-automatic')), findsOneWidget);
      await tester.enterText(find.byKey(const ValueKey('model-search')), 'llama');
      await tester.pump();
      expect(find.text('CLAUDE'), findsNothing);
      expect(find.byKey(const ValueKey('model-automatic')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('model-local/llama3.2')));
      await tester.pumpAndSettle();
      expect(picked?.model, 'local/llama3.2');
    });

    testWidgets('automatic returns a null model; unsupported server offers the typed name', (tester) async {
      final conn = ApiConnection(features: const {});
      ModelChoice? picked;
      await pumpWith(tester, Scaffold(body: Builder(builder: (context) => TextButton(onPressed: () async => picked = await showModelPicker(context, current: 'x'), child: const Text('open')))), conn);
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.text('llama3.2'), findsOneWidget);
      await tester.enterText(find.byKey(const ValueKey('model-search')), 'custom-model');
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('model-custom')));
      await tester.pumpAndSettle();
      expect(picked?.model, 'custom-model');
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('model-automatic')));
      await tester.pumpAndSettle();
      expect(picked, isNotNull);
      expect(picked!.model, isNull);
    });
  });

  group('Settings > Models', () {
    testWidgets('shows provider health, roles and no model-override text field', (tester) async {
      final conn = ApiConnection(handler: defaultHandler);
      await pumpWith(tester, const Scaffold(body: SettingsSheet()), conn, size: const Size(412, 1400));
      await tester.pumpAndSettle();
      expect(find.text('Model override (blank = auto)'), findsNothing);
      expect(find.byKey(const ValueKey('provider-claude')), findsOneWidget);
      expect(find.textContaining('healthy'), findsOneWidget);
      expect(find.textContaining('unreachable'), findsOneWidget);
      expect(find.textContaining('disabled'), findsOneWidget);
      expect(find.text('connect ECONNREFUSED'), findsOneWidget);
      expect(find.byKey(const ValueKey('role-fast')), findsOneWidget);
      expect(find.text('claude/claude-sonnet-5-5'), findsOneWidget);
      expect(find.byTooltip('Change fast model'), findsOneWidget);
    });

    testWidgets('roles are read-only without permission', (tester) async {
      final conn = ApiConnection(handler: (f) => defaultHandler(f, canEdit: false));
      await pumpWith(tester, const Scaffold(body: SettingsSheet()), conn, size: const Size(412, 1400));
      await tester.pumpAndSettle();
      expect(find.byTooltip('Change fast model'), findsNothing);
      expect(find.textContaining("can't change roles"), findsOneWidget);
    });

    testWidgets('editing a role sends models_set_role; a refusal is shown', (tester) async {
      final conn = ApiConnection(handler: (f) => defaultHandler(f, failRole: true));
      await pumpWith(tester, const Scaffold(body: SettingsSheet()), conn, size: const Size(412, 1400));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Change fast model'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('model-local/llama3.2')));
      await tester.pumpAndSettle();
      expect(conn.sentFrames.any((f) => f['type'] == 'models_set_role' && f['role'] == 'fast' && f['model'] == 'local/llama3.2'), true);
      expect(find.textContaining('config:write'), findsOneWidget);
    });

    testWidgets('older server: explains the limitation, still offers the default model picker', (tester) async {
      final conn = ApiConnection(features: const {});
      await pumpWith(tester, const Scaffold(body: SettingsSheet()), conn, size: const Size(412, 1400));
      await tester.pumpAndSettle();
      expect(find.textContaining('older than the app'), findsOneWidget);
      expect(find.byKey(const ValueKey('default-model')), findsOneWidget);
      expect(find.byKey(const ValueKey('provider-claude')), findsNothing);
      expect(conn.sentFrames, isEmpty);
    });
  });

  group('composer model chip', () {
    testWidgets('shows Auto, then the chosen model after picking', (tester) async {
      final conn = ApiConnection(handler: defaultHandler);
      setSurface(tester, const Size(412, 900));
      await tester.pumpWidget(harnessApp(const Scaffold(body: Align(alignment: Alignment.bottomCenter, child: Composer())), [
        connectionControllerProvider.overrideWith(() => conn),
      ]));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('Auto'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('model-chip')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('model-claude/claude-opus-5-5')));
      await tester.pumpAndSettle();
      expect(find.text('claude-opus-5-5'), findsOneWidget);
      expect(conn.sentFrames.any((f) => f['type'] == 'model_select' && f['model'] == 'claude/claude-opus-5-5'), true);
      await tester.pump(const Duration(seconds: 1)); // let the debounced session save fire
    });

    testWidgets('a rejected selection keeps the previous model and explains why', (tester) async {
      final conn = ApiConnection(handler: (f) => defaultHandler(f, rejectModel: true));
      setSurface(tester, const Size(412, 900));
      await tester.pumpWidget(harnessApp(const Scaffold(body: Align(alignment: Alignment.bottomCenter, child: Composer())), [
        connectionControllerProvider.overrideWith(() => conn),
      ]));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const ValueKey('model-chip')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('model-local/llama3.2')));
      await tester.pumpAndSettle();
      expect(find.text('Auto'), findsOneWidget);
      expect(find.textContaining('is not configured'), findsOneWidget);
    });
  });

  group('subagent UI', () {
    SubagentRun run(SubagentStatus st, {String progress = '', String? result, String? error, int? dur}) => SubagentRun(
          runId: 'r', agent: 'researcher', status: st, progress: progress, result: result, error: error, durationMs: dur,
          model: 'claude/sonnet', toolCalls: 2, createdAt: DateTime.fromMillisecondsSinceEpoch(0), startedAt: DateTime.fromMillisecondsSinceEpoch(0),
        );

    for (final st in SubagentStatus.values) {
      testWidgets('status chip: ${st.name}', (tester) async {
        await tester.pumpWidget(MaterialApp(home: Scaffold(body: SubagentStatusChip(status: st))));
        expect(find.text(st.name), findsOneWidget);
      });
    }

    testWidgets('running card streams progress and cancels', (tester) async {
      var cancelled = 0;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(body: SubagentCardBody(run: run(SubagentStatus.running, progress: 'Searching the web…'), expanded: false, onToggle: () {}, onCancel: () => cancelled++, now: () => DateTime.fromMillisecondsSinceEpoch(65000))),
      ));
      expect(find.text('researcher'), findsOneWidget);
      expect(find.text('running'), findsOneWidget);
      expect(find.text('1m 05s'), findsOneWidget);
      expect(find.text('Searching the web…'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('subagent-cancel')));
      expect(cancelled, 1);
    });

    testWidgets('finished card: collapsible result, no cancel button', (tester) async {
      var expanded = false;
      late StateSetter set;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: StatefulBuilder(builder: (context, setState) {
            set = setState;
            return SubagentCardBody(run: run(SubagentStatus.succeeded, result: 'The final report', dur: 4000), expanded: expanded, onToggle: () => set(() => expanded = !expanded), onCancel: () {});
          }),
        ),
      ));
      expect(find.text('4s'), findsOneWidget);
      expect(find.byKey(const ValueKey('subagent-cancel')), findsNothing);
      expect(find.text('The final report'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('subagent-result-toggle')));
      await tester.pump();
      expect(find.text('The final report'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('subagent-result-toggle')));
      await tester.pump();
      expect(find.text('The final report'), findsNothing);
    });

    testWidgets('failed / timeout cards show the error', (tester) async {
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: SubagentCardBody(run: run(SubagentStatus.failed, error: 'provider exploded'), expanded: false, onToggle: () {}, onCancel: () {}))));
      expect(find.text('provider exploded'), findsOneWidget);
      expect(find.text('failed'), findsOneWidget);
    });

    testWidgets('chat card follows live events and cancel sends subagent_cancel', (tester) async {
      final conn = ApiConnection();
      setSurface(tester, const Size(412, 700));
      await tester.pumpWidget(harnessApp(const Scaffold(body: SubagentRunCard(runId: 'r')), [connectionControllerProvider.overrideWith(() => conn)]));
      final c = ProviderScope.containerOf(tester.element(find.byType(Scaffold)));
      expect(find.byType(SubagentCardBody), findsNothing);
      SubagentEvent e(String ev, SubagentStatus st, {String? delta, String? result}) =>
          SubagentEvent(event: ev, runId: 'r', agent: 'analyst', status: st, delta: delta, result: result, timestamp: DateTime.now().millisecondsSinceEpoch);
      c.read(subagentControllerProvider.notifier).onEvent(e('started', SubagentStatus.running));
      c.read(subagentControllerProvider.notifier).onEvent(e('progress', SubagentStatus.running, delta: 'thinking hard'));
      await tester.pump();
      expect(find.text('analyst'), findsOneWidget);
      expect(find.text('thinking hard'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('subagent-cancel')));
      expect(conn.sentFrames.single['type'], 'subagent_cancel');
      expect(conn.sentFrames.single['runId'], 'r');
      c.read(subagentControllerProvider.notifier).onEvent(e('completed', SubagentStatus.succeeded, result: 'all done'));
      await tester.pump();
      expect(find.text('succeeded'), findsOneWidget);
      expect(find.byKey(const ValueKey('subagent-cancel')), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Subagents sheet lists runs and filters by status', (tester) async {
      final conn = ApiConnection(handler: defaultHandler);
      await pumpWith(tester, const Scaffold(body: SubagentsSheet()), conn);
      await tester.pump(const Duration(milliseconds: 200)); // a running card animates forever: no pumpAndSettle
      expect(find.text('researcher'), findsOneWidget);
      expect(find.text('developer'), findsOneWidget);
      expect(find.text('analyst'), findsOneWidget);
      await tester.ensureVisible(find.byKey(const ValueKey('filter-active')));
      await tester.tap(find.byKey(const ValueKey('filter-active')));
      await tester.pump();
      expect(find.text('analyst'), findsOneWidget);
      expect(find.text('researcher'), findsNothing);
      await tester.ensureVisible(find.byKey(const ValueKey('filter-failed')));
      await tester.tap(find.byKey(const ValueKey('filter-failed')));
      await tester.pump();
      expect(find.text('developer'), findsOneWidget);
      expect(find.text('analyst'), findsNothing);
      await tester.ensureVisible(find.byKey(const ValueKey('filter-succeeded')));
      await tester.tap(find.byKey(const ValueKey('filter-succeeded')));
      await tester.pump();
      expect(find.text('researcher'), findsOneWidget);
      await tester.ensureVisible(find.byKey(const ValueKey('filter-stopped')));
      await tester.tap(find.byKey(const ValueKey('filter-stopped')));
      await tester.pump();
      expect(find.textContaining('No cancelled runs'), findsOneWidget);
      expect(conn.sentFrames.first['type'], 'subagent_list');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Subagents sheet shows the server error when the list fails', (tester) async {
      final conn = ApiConnection();
      await pumpWith(tester, const Scaffold(body: SubagentsSheet()), conn);
      await tester.pumpAndSettle();
      expect(find.text('The server did not answer.'), findsOneWidget);
    });

    testWidgets('app-bar button is hidden on servers without subagent support', (tester) async {
      await pumpWith(tester, const Scaffold(body: Row(children: [SubagentsButton()])), ApiConnection(features: const {}));
      expect(find.byKey(const ValueKey('subagents-button')), findsNothing);
    });

    testWidgets('app-bar button appears when the server supports subagents', (tester) async {
      await pumpWith(tester, const Scaffold(body: Row(children: [SubagentsButton()])), ApiConnection());
      expect(find.byKey(const ValueKey('subagents-button')), findsOneWidget);
    });
  });
}
