import 'dart:async';

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../chat/chat_controller.dart';
import '../chat/proactive_controller.dart';
import '../core/app_config.dart';
import '../services/voice/tts_controller.dart';
import '../services/ws/connection_controller.dart';
import 'autonomy/autonomy_control.dart';
import 'chat/composer.dart';
import 'chat/connection_badge.dart';
import 'chat/empty_state.dart';
import 'chat/message_bubbles.dart';
import 'format.dart';
import 'history/history_drawer.dart';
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

class _ChatScreenState extends ConsumerState<ChatScreen> with WidgetsBindingObserver {
  final _scrollController = ScrollController();
  final _showJump = ValueNotifier<bool>(false);
  bool _stick = true;
  bool _initialJumpDone = false;
  bool _pagingOlder = false;
  bool _drawerOpen = false;
  bool _resumed = true;
  String? _jumpedFor;
  double? _lastPixels;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _scrollController.addListener(_onScroll);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _resumed = state == AppLifecycleState.resumed;
    if (_resumed) _maybeAcknowledge();
  }

  bool get _atBottom => !_scrollController.hasClients || _scrollController.position.maxScrollExtent - _scrollController.position.pixels < 48;

  void _maybeAcknowledge() {
    if (!mounted || !_resumed || _drawerOpen || !_atBottom) return;
    final chat = ref.read(chatControllerProvider);
    if (!chat.isProactiveChat || !chat.historyLoaded || chat.loadingHistory || !chat.online) return;
    if (ref.read(proactiveControllerProvider).unreadCount == 0) return;
    ref.read(proactiveControllerProvider.notifier).reportSeen();
  }

  Future<void> _loadOlder() async {
    if (_pagingOlder) return;
    final chat = ref.read(chatControllerProvider);
    if (!chat.hasOlder || chat.loadingOlder || chat.loadingHistory) return;
    _pagingOlder = true;
    final position = _scrollController.position;
    final extentBefore = position.maxScrollExtent;
    final offsetBefore = position.pixels;
    await ref.read(chatControllerProvider.notifier).loadOlder();
    void settle(int tries) {
      if (!mounted || !_scrollController.hasClients) return;
      final grown = _scrollController.position.maxScrollExtent - extentBefore;
      if (grown > 0) _scrollController.jumpTo(offsetBefore + grown);
      if (tries > 0) {
        WidgetsBinding.instance.addPostFrameCallback((_) => settle(tries - 1));
      } else {
        _pagingOlder = false;
      }
    }
    WidgetsBinding.instance.addPostFrameCallback((_) => settle(1));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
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
    if (p.pixels < 320 && p.userScrollDirection == ScrollDirection.forward) unawaited(_loadOlder());
    if (nearBottom) _maybeAcknowledge();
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

    if (_jumpedFor != chat.sessionId) {
      _jumpedFor = chat.sessionId;
      _initialJumpDone = false;
      _stick = true;
    }

    if (!_initialJumpDone && chat.messages.isNotEmpty) {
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

    final unread = ref.watch(proactiveControllerProvider.select((p) => p.unreadCount));
    WidgetsBinding.instance.addPostFrameCallback((_) => _maybeAcknowledge());

    return Scaffold(
      drawer: const HistoryDrawer(),
      onDrawerChanged: (open) {
        _drawerOpen = open;
        if (!open) _maybeAcknowledge();
      },
      appBar: AppBar(
        leading: Builder(
          builder: (context) => IconButton(
            key: const ValueKey('open-history'),
            tooltip: unread > 0 ? 'Chats, $unread unread' : 'Chats',
            icon: Badge(
              isLabelVisible: unread > 0,
              backgroundColor: JarvisColors.cyan,
              smallSize: 9,
              child: const Icon(Icons.menu),
            ),
            onPressed: () => Scaffold.of(context).openDrawer(),
          ),
        ),
        title: LayoutBuilder(
          builder: (context, box) => Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              HoloCore(size: 24, state: coreStateFor(connection, busy: streaming, speaking: speaking)),
              if (box.maxWidth >= 110) ...[
                const SizedBox(width: 10),
                const Flexible(child: Text('JARVIS', overflow: TextOverflow.ellipsis)),
              ],
            ],
          ),
        ),
        actions: [
          const AutonomyBadge(),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.xs),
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
                    ? (chat.loadingHistory
                        ? const Center(child: CircularProgressIndicator(key: ValueKey('history-loading'), strokeWidth: 2))
                        : ChatEmptyState(online: chat.online))
                    : MessageList(
                        loadingOlder: chat.loadingOlder,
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
          if (chat.historyError != null)
            ErrorBanner(
              message: 'Could not load this chat: ${chat.historyError}',
              actionLabel: 'Retry',
              onDismiss: () => unawaited(ref.read(chatControllerProvider.notifier).syncHistory()),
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
    this.loadingOlder = false,
    this.onRetry,
    this.onSpeak,
    this.now,
  });

  final List<ChatMessage> messages;
  final ScrollController controller;
  final bool loadingOlder;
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
        itemCount: messages.length + (loadingOlder ? 1 : 0),
        itemBuilder: (context, rawIndex) {
          if (loadingOlder && rawIndex == 0) {
            return const Padding(
              padding: EdgeInsets.only(bottom: JarvisSpace.md),
              child: Center(child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(key: ValueKey('older-loading'), strokeWidth: 2))),
            );
          }
          final index = loadingOlder ? rawIndex - 1 : rawIndex;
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
  const ErrorBanner({super.key, required this.message, required this.onDismiss, this.actionLabel = 'Dismiss'});

  final String message;
  final VoidCallback onDismiss;
  final String actionLabel;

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
            child: Text(actionLabel),
          ),
        ],
      ),
    );
  }
}
