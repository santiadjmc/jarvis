import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'alerts/alert_bridge.dart';
import 'control/control_controller.dart';
import 'alerts/push_service.dart';
import 'chat/chat_controller.dart';
import 'chat/draft_controller.dart';
import 'chat/proactive_controller.dart';
import 'chat/sessions_controller.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'services/attachments/share_intent_service.dart';
import 'core/app_config.dart';
import 'services/automation/system_assistant_service.dart';
import 'services/background/background_connection_service.dart';
import 'services/ws/connection_controller.dart';
import 'ui/alerts/alert_screen.dart';
import 'ui/shell/app_shell.dart';
import 'ui/setup_screen.dart';
import 'ui/theme/jarvis_theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  BackgroundConnectionService.init();
  runApp(const ProviderScope(child: JarvisApp()));
}

class JarvisApp extends StatelessWidget {
  const JarvisApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Jarvis',
      debugShowCheckedModeBanner: false,
      theme: buildJarvisTheme(),
      builder: (context, child) => AlertOverlay(child: child ?? const SizedBox.shrink()),
      home: const HomeRouter(),
    );
  }
}

class HomeRouter extends ConsumerStatefulWidget {
  const HomeRouter({super.key});

  @override
  ConsumerState<HomeRouter> createState() => _HomeRouterState();
}

class _HomeRouterState extends ConsumerState<HomeRouter> with WidgetsBindingObserver {
  bool _autoConnectTried = false;
  bool _pendingAssistantVoiceStart = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    ref.read(sessionsControllerProvider);
    ref.read(proactiveControllerProvider);
    ref.read(alertBridgeProvider);
    ref.read(controlBridgeProvider);
    ref.read(pushControllerProvider);
    WidgetsBinding.instance.addPostFrameCallback((_) => _maybeAutoConnect());
    unawaited(_checkAssistantTrigger());
    unawaited(_checkShared());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_checkAssistantTrigger());
      unawaited(_checkShared());
    }
  }

  Future<void> _checkShared() async {
    if (ref.read(connectionControllerProvider).status != ConnectionStatus.connected) return;
    final shared = await ShareIntentService.consume();
    if (shared == null || !mounted) return;
    final text = shared.text;
    if (text != null && text.trim().isNotEmpty) ref.read(sharedTextProvider.notifier).offer(text);
    if (shared.files.isEmpty) return;
    await ref.read(draftControllerProvider.notifier).addFiles([
      for (final f in shared.files) XFile(f.path, name: f.name, mimeType: f.mime),
    ]);
    for (final f in shared.files) {
      try {
        await File(f.path).delete();
      } catch (_) {}
    }
  }

  Future<void> _checkAssistantTrigger() async {
    final triggered = await SystemAssistantService.consumeAssistantTrigger();
    if (triggered && mounted) setState(() => _pendingAssistantVoiceStart = true);
  }

  Future<void> _maybeAutoConnect() async {
    if (_autoConnectTried) return;
    final cfg = ref.read(settingsControllerProvider);
    final alreadyConnected = ref.read(connectionControllerProvider).status == ConnectionStatus.connected;
    if (!cfg.isConfigured || alreadyConnected) return;
    _autoConnectTried = true;
    await ref.read(connectionControllerProvider.notifier).connect(cfg.host, cfg.apiKey!);
  }

  @override
  Widget build(BuildContext context) {
    final connection = ref.watch(connectionControllerProvider);
    final config = ref.watch(settingsControllerProvider);
    ref.listen(connectionControllerProvider.select((c) => c.status), (prev, next) {
      if (next == ConnectionStatus.connected) unawaited(_checkShared());
    });

    if (config.isConfigured && !_autoConnectTried && connection.status == ConnectionStatus.disconnected) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _maybeAutoConnect());
    }

    if (_pendingAssistantVoiceStart && connection.status == ConnectionStatus.connected) {
      _pendingAssistantVoiceStart = false;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        ref.read(chatControllerProvider.notifier).startVoiceInput();
      });
    }

    final showChat = connection.status == ConnectionStatus.connected ||
        (connection.hasConnectedOnce &&
            (connection.status == ConnectionStatus.retrying || connection.status == ConnectionStatus.connecting));
    return showChat ? const AppShell() : const SetupScreen();
  }
}
