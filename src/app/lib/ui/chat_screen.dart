import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../chat/chat_controller.dart';
import '../core/app_config.dart';
import '../services/voice/tts_controller.dart';
import '../services/ws/connection_controller.dart';
import 'chat/composer.dart';
import 'chat/connection_badge.dart';
import 'chat/empty_state.dart';
import 'chat/message_bubbles.dart';
import 'format.dart';
import 'settings_sheet.dart';
import 'subagents/subagents_sheet.dart';
import 'theme/jarvis_theme.dart';

/// Opens the settings sheet.
Future<void> showSettings(BuildContext context) => showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => const SettingsSheet(),
    );

class ChatScreen extends ConsumerStatefulWidget {
  const ChatScreen({super.key});

  @override
  ConsumerState<ChatScreen> createState() => _ChatScreenState();
}

class _ChatScreenState extends ConsumerState<ChatScreen> {
  final _scrollController = ScrollController();
  final _showJump = ValueNotifier<bool>(false);
  bool _stick = true;
  bool _initialJumpDone = false;
  double? _lastPixels;

  @override
  void initState() {
    super.initState();
    _scrollController.addListener(_onScroll);
  }

  @override
  void dispose() {
    _scrollController.dispose();
    _showJump.dispose();
    super.dispose();
  }

  void _onScroll() {
    if (!_scrollController.hasClients) return;
    final p = _scrollController.position;
    _lastPixels ??= p.pixels;
    final nearBottom = p.maxScrollExtent - p.pixels < 24;
    if (nearBottom) {
      _stick = true;
    } else if (p.pixels < _lastPixels!) {
      _stick = false;
    }
    _lastPixels = p.pixels;
    final show = p.maxScrollExtent - p.pixels > 240;
    if (_showJump.value != show) _showJump.value = show;
  }

  Future<void> _jumpToBottom() async {
    if (!_scrollController.hasClients) return;
    _stick = true;
    await _scrollController.animateTo(
      _scrollController.position.maxScrollExtent,
      duration: const Duration(milliseconds: 250),
      curve: Curves.easeOut,
    );
    // The lazy list may have grown while scrolling: land exactly on the end.
    if (_scrollController.hasClients) {
      _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
    }
  }

  Future<void> _reconnect() async {
    final cfg = ref.read(settingsControllerProvider);
    if (!cfg.isConfigured) return;
    await ref.read(connectionControllerProvider.notifier).connect(cfg.host, cfg.apiKey!);
  }

  @override
  Widget build(BuildContext context) {
    final chat = ref.watch(chatControllerProvider);
    final connection = ref.watch(connectionControllerProvider);
    final streaming = chat.messages.any((m) => !m.complete);
    final speaking = ref.watch(ttsControllerProvider).status == TtsStatus.playing;
    final lastIsUser = chat.messages.isNotEmpty && chat.messages.last.role == MessageRole.user;
    final follow = lastIsUser || (streaming && _stick);

    if (!_initialJumpDone && chat.messages.isNotEmpty) {
      // Opening a conversation (or history finishing loading) lands on the latest message.
      _initialJumpDone = true;
      void jump(int tries) {
        if (!mounted || !_scrollController.hasClients) return;
        _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
        // Lazy lists refine their extent as items are laid out: settle once more.
        if (tries > 0) WidgetsBinding.instance.addPostFrameCallback((_) => jump(tries - 1));
      }
      WidgetsBinding.instance.addPostFrameCallback((_) => jump(2));
    }

    if (follow && _scrollController.hasClients) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!_scrollController.hasClients) return;
        _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
      });
    }

    return Scaffold(
      appBar: AppBar(
        title: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            ReactorCore(size: 22, active: streaming || speaking),
            const SizedBox(width: 10),
            const Text('JARVIS'),
          ],
        ),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: JarvisSpace.sm),
            child: Center(child: ConnectionBadge(connection: connection)),
          ),
          const SubagentsButton(),
          IconButton(
            icon: const Icon(Icons.settings_outlined),
            tooltip: 'Settings',
            onPressed: () => showSettings(context),
          ),
          const SizedBox(width: JarvisSpace.xs),
        ],
      ),
      body: Column(
        children: [
          ConnectionBanner(connection: connection, onRetry: _reconnect),
          Expanded(
            child: Stack(
              children: [
                chat.messages.isEmpty
                    ? ChatEmptyState(online: chat.online)
                    : MessageList(
                        messages: chat.messages,
                        controller: _scrollController,
                        onRetry: retryCallback(ref),
                        onSpeak: ref.read(chatControllerProvider.notifier).speakMessage,
                      ),
                Positioned(
                  right: JarvisSpace.lg,
                  bottom: JarvisSpace.sm,
                  child: ValueListenableBuilder<bool>(
                    valueListenable: _showJump,
                    builder: (context, show, _) => AnimatedSwitcher(
                      duration: const Duration(milliseconds: 150),
                      child: show
                          ? FloatingActionButton.small(
                              key: const ValueKey('jump-to-bottom'),
                              heroTag: null,
                              tooltip: 'Jump to latest',
                              backgroundColor: JarvisColors.panelRaised,
                              foregroundColor: JarvisColors.cyan,
                              onPressed: _jumpToBottom,
                              child: const Icon(Icons.keyboard_arrow_down),
                            )
                          : const SizedBox.shrink(),
                    ),
                  ),
                ),
              ],
            ),
          ),
          if (chat.pendingError != null)
            ErrorBanner(
              message: chat.pendingError!,
              onDismiss: () => ref.read(chatControllerProvider.notifier).clearPendingError(),
            ),
          Center(
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: JarvisSpace.contentMaxWidth + 2 * JarvisSpace.lg),
              child: Composer(),
            ),
          ),
        ],
      ),
    );
  }
}

/// The scrolling conversation, centred in a readable column on wide screens.
class MessageList extends StatelessWidget {
  const MessageList({
    super.key,
    required this.messages,
    required this.controller,
    this.onRetry,
    this.onSpeak,
    this.now,
  });

  final List<ChatMessage> messages;
  final ScrollController controller;
  final VoidCallback? onRetry;
  final void Function(String id, String text)? onSpeak;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: 'Conversation',
      child: ListView.builder(
        controller: controller,
        padding: EdgeInsets.symmetric(
          horizontal: _sidePadding(MediaQuery.sizeOf(context).width),
          vertical: JarvisSpace.lg,
        ),
        itemCount: messages.length,
        itemBuilder: (context, index) {
          final m = messages[index];
          final prev = index > 0 ? messages[index - 1] : null;
          final isLast = index == messages.length - 1;
          final divider = needsTimeDivider(prev?.createdAt, m.createdAt);
          final gap = index == 0 ? 0.0 : (divider ? JarvisSpace.lg : messageGap(sameRoleAsPrevious: prev?.role == m.role));
          // Retry is offered on a failed latest message only.
          final failed = m.role == MessageRole.error || (m.errorMessage != null && m.complete);
          return Padding(
            padding: EdgeInsets.only(top: gap),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (divider) TimeDivider(time: m.createdAt, now: now),
                MessageBubble(
                  message: m,
                  onRetry: isLast && failed ? onRetry : null,
                  onSpeak: onSpeak,
                ),
              ],
            ),
          );
        },
      ),
    );
  }

  static double _sidePadding(double width) {
    final base = JarvisSpace.lg;
    final extra = (width - JarvisSpace.contentMaxWidth) / 2;
    return extra > base ? extra : base;
  }
}

class ErrorBanner extends StatelessWidget {
  const ErrorBanner({super.key, required this.message, required this.onDismiss});

  final String message;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      liveRegion: true,
      child: MaterialBanner(
        backgroundColor: JarvisSurface.dangerPanel,
        leading: const Icon(Icons.error_outline, color: JarvisColors.danger),
        content: Text(message, style: const TextStyle(color: JarvisColors.danger, fontSize: 13)),
        actions: [
          TextButton(
            onPressed: onDismiss,
            style: TextButton.styleFrom(foregroundColor: JarvisColors.danger, minimumSize: const Size(48, 44)),
            child: const Text('Dismiss'),
          ),
        ],
      ),
    );
  }
}
