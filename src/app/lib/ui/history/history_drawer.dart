import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../chat/chat_controller.dart';
import '../../chat/proactive_controller.dart';
import '../../chat/sessions_controller.dart';
import '../../protocol/jarvis_protocol.dart';
import '../format.dart';
import '../theme/jarvis_theme.dart';

String sessionTitle(SessionSummary s) {
  final title = s.title.trim();
  if (title.isNotEmpty) return title;
  final preview = s.preview.trim();
  return preview.isNotEmpty ? preview : 'New chat';
}

class HistoryDrawer extends ConsumerStatefulWidget {
  const HistoryDrawer({super.key, this.now});

  final DateTime? now;

  @override
  ConsumerState<HistoryDrawer> createState() => _HistoryDrawerState();
}

class _HistoryDrawerState extends ConsumerState<HistoryDrawer> {
  final _search = TextEditingController();
  final _scroll = ScrollController();
  Timer? _debounce;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
    Future.microtask(() {
      if (mounted) unawaited(ref.read(sessionsControllerProvider.notifier).reload());
    });
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _search.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _onScroll() {
    if (!_scroll.hasClients) return;
    if (_scroll.position.maxScrollExtent - _scroll.position.pixels < 240) {
      unawaited(ref.read(sessionsControllerProvider.notifier).loadMore());
    }
  }

  void _fillViewport() {
    if (!mounted || !_scroll.hasClients) return;
    final sessions = ref.read(sessionsControllerProvider);
    if (sessions.nextCursor == null || sessions.loading || sessions.loadingMore) return;
    if (_scroll.position.maxScrollExtent <= 0) unawaited(ref.read(sessionsControllerProvider.notifier).loadMore());
  }

  void _onQuery(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 300), () {
      if (mounted) unawaited(ref.read(sessionsControllerProvider.notifier).setQuery(value));
    });
    setState(() {});
  }

  void _open(String id) {
    Navigator.of(context).pop();
    unawaited(ref.read(chatControllerProvider.notifier).openSession(id));
  }

  void _newChat() {
    Navigator.of(context).pop();
    ref.read(chatControllerProvider.notifier).newChat();
  }

  Future<void> _rename(SessionSummary s) async {
    final title = await showDialog<String>(context: context, builder: (_) => _RenameDialog(initial: sessionTitle(s)));
    if (title == null || title.trim().isEmpty || title.trim() == sessionTitle(s)) return;
    final error = await ref.read(sessionsControllerProvider.notifier).rename(s.sessionId, title);
    if (error != null && mounted) _snack(error);
  }

  Future<void> _delete(SessionSummary s) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        key: const ValueKey('delete-dialog'),
        backgroundColor: JarvisColors.panel,
        title: const Text('Delete this chat?'),
        content: Text('"${sessionTitle(s)}" and its messages will be removed from the server for every device. This cannot be undone.'),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
          FilledButton(
            key: const ValueKey('delete-confirm'),
            onPressed: () => Navigator.of(context).pop(true),
            style: FilledButton.styleFrom(backgroundColor: JarvisColors.danger, foregroundColor: JarvisColors.void_),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    final error = await ref.read(sessionsControllerProvider.notifier).remove(s.sessionId);
    if (error != null && mounted) _snack(error);
  }

  void _snack(String text) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));

  Future<void> _actions(SessionSummary s) async {
    final choice = await showModalBottomSheet<String>(
      context: context,
      builder: (context) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(
            key: const ValueKey('action-rename'),
            leading: const Icon(Icons.edit_outlined),
            title: const Text('Rename'),
            onTap: () => Navigator.of(context).pop('rename'),
          ),
          ListTile(
            key: const ValueKey('action-delete'),
            leading: const Icon(Icons.delete_outline, color: JarvisColors.danger),
            title: const Text('Delete', style: TextStyle(color: JarvisColors.danger)),
            onTap: () => Navigator.of(context).pop('delete'),
          ),
        ]),
      ),
    );
    if (!mounted) return;
    if (choice == 'rename') await _rename(s);
    if (choice == 'delete') await _delete(s);
  }

  @override
  Widget build(BuildContext context) {
    final sessions = ref.watch(sessionsControllerProvider);
    final activeId = ref.watch(chatControllerProvider.select((c) => c.sessionId));
    final unread = ref.watch(proactiveControllerProvider.select((p) => p.unreadCount));
    final searching = sessions.query.trim().isNotEmpty;
    final pinned = searching ? null : (sessions.proactive ?? _placeholderJarvis);
    final items = sessions.regular;
    final now = widget.now ?? DateTime.now();
    WidgetsBinding.instance.addPostFrameCallback((_) => _fillViewport());

    return Drawer(
      key: const ValueKey('history-drawer'),
      backgroundColor: JarvisColors.panel,
      child: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(JarvisSpace.lg, JarvisSpace.md, JarvisSpace.sm, JarvisSpace.xs),
              child: Row(children: [
                const Expanded(child: Text('Chats', style: JarvisText.title)),
                FilledButton.icon(
                  key: const ValueKey('new-chat'),
                  onPressed: _newChat,
                  icon: const Icon(Icons.add, size: 18),
                  label: const Text('New chat'),
                  style: FilledButton.styleFrom(
                    backgroundColor: JarvisColors.cyan,
                    foregroundColor: JarvisColors.void_,
                    minimumSize: const Size(48, 40),
                  ),
                ),
              ]),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.lg, vertical: JarvisSpace.sm),
              child: TextField(
                key: const ValueKey('history-search'),
                controller: _search,
                onChanged: _onQuery,
                textInputAction: TextInputAction.search,
                style: const TextStyle(color: JarvisColors.ink),
                decoration: InputDecoration(
                  hintText: 'Search chats',
                  prefixIcon: const Icon(Icons.search),
                  suffixIcon: _search.text.isEmpty
                      ? null
                      : IconButton(
                          tooltip: 'Clear search',
                          icon: const Icon(Icons.close),
                          onPressed: () {
                            _search.clear();
                            _onQuery('');
                          },
                        ),
                ),
              ),
            ),
            if (sessions.loading) const LinearProgressIndicator(minHeight: 2),
            Expanded(
              child: RefreshIndicator(
                onRefresh: () => ref.read(sessionsControllerProvider.notifier).reload(),
                child: ListView(
                  controller: _scroll,
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.only(bottom: JarvisSpace.lg),
                  children: [
                    if (pinned != null)
                      _SessionTile(
                        key: const ValueKey('session-jarvis'),
                        session: pinned,
                        title: 'Jarvis',
                        subtitle: pinned.preview.trim().isEmpty ? 'Results of your scheduled tasks' : pinned.preview.trim(),
                        selected: activeId == proactiveSessionId,
                        pinned: true,
                        unread: unread,
                        now: now,
                        onTap: () => _open(proactiveSessionId),
                        onActions: null,
                      ),
                    for (final s in items)
                      _SessionTile(
                        key: ValueKey('session-${s.sessionId}'),
                        session: s,
                        title: sessionTitle(s),
                        subtitle: s.preview.trim(),
                        selected: s.sessionId == activeId,
                        busy: sessions.busy[s.sessionId],
                        now: now,
                        onTap: () => _open(s.sessionId),
                        onActions: () => _actions(s),
                      ),
                    if (sessions.loadingMore)
                      const Padding(padding: EdgeInsets.all(JarvisSpace.lg), child: Center(child: CircularProgressIndicator(strokeWidth: 2))),
                    if (sessions.error != null && items.isEmpty)
                      Padding(
                        padding: const EdgeInsets.all(JarvisSpace.lg),
                        child: Text(sessions.error!, key: const ValueKey('history-error'), style: JarvisText.caption.copyWith(color: JarvisColors.danger)),
                      ),
                    if (sessions.loaded && items.isEmpty && sessions.error == null)
                      Padding(
                        padding: const EdgeInsets.all(JarvisSpace.xl),
                        child: Text(
                          searching ? 'No chat matches "${sessions.query.trim()}".' : 'Your conversations will show up here.',
                          key: const ValueKey('history-empty'),
                          textAlign: TextAlign.center,
                          style: JarvisText.bodySmall,
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  static const _placeholderJarvis = SessionSummary(sessionId: proactiveSessionId, title: 'Jarvis', createdAt: 0, updatedAt: 0, messageCount: 0);
}

class _RenameDialog extends StatefulWidget {
  const _RenameDialog({required this.initial});

  final String initial;

  @override
  State<_RenameDialog> createState() => _RenameDialogState();
}

class _RenameDialogState extends State<_RenameDialog> {
  late final TextEditingController _controller = TextEditingController(text: widget.initial);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        backgroundColor: JarvisColors.panel,
        title: const Text('Rename chat'),
        content: TextField(
          key: const ValueKey('rename-field'),
          controller: _controller,
          autofocus: true,
          maxLength: 120,
          textInputAction: TextInputAction.done,
          onSubmitted: (v) => Navigator.of(context).pop(v),
          decoration: const InputDecoration(hintText: 'Chat name'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Cancel')),
          FilledButton(
            key: const ValueKey('rename-confirm'),
            onPressed: () => Navigator.of(context).pop(_controller.text),
            child: const Text('Save'),
          ),
        ],
      );
}

class _SessionTile extends StatelessWidget {
  const _SessionTile({
    super.key,
    required this.session,
    required this.title,
    required this.subtitle,
    required this.selected,
    required this.now,
    required this.onTap,
    required this.onActions,
    this.pinned = false,
    this.unread = 0,
    this.busy,
  });

  final SessionSummary session;
  final String title;
  final String subtitle;
  final bool selected;
  final bool pinned;
  final int unread;
  final SessionBusy? busy;
  final DateTime now;
  final VoidCallback onTap;
  final VoidCallback? onActions;

  @override
  Widget build(BuildContext context) {
    final when = session.updatedAt > 0 ? formatSessionTime(DateTime.fromMillisecondsSinceEpoch(session.updatedAt), now) : '';
    return Semantics(
      label: '$title${unread > 0 ? ', $unread unread' : ''}',
      child: ListTile(
        selected: selected,
        selectedTileColor: JarvisColors.panelRaised,
        selectedColor: JarvisColors.cyan,
        enabled: busy == null,
        onTap: onTap,
        onLongPress: onActions,
        leading: Icon(pinned ? Icons.bolt : Icons.chat_bubble_outline, size: 20, color: selected ? JarvisColors.cyan : JarvisColors.inkMuted),
        title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.label.copyWith(color: selected ? JarvisColors.cyan : JarvisColors.ink)),
        subtitle: (when.isEmpty && subtitle.isEmpty)
            ? null
            : Text.rich(
                TextSpan(children: [
                  if (when.isNotEmpty) TextSpan(text: subtitle.isEmpty ? when : '$when · ', style: JarvisText.monoSmall),
                  if (subtitle.isNotEmpty) TextSpan(text: subtitle),
                ]),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: JarvisText.caption,
              ),
        trailing: busy != null
            ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
            : unread > 0
                ? Container(
                    key: const ValueKey('unread-badge'),
                    height: 22,
                    constraints: const BoxConstraints(minWidth: 22),
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    decoration: BoxDecoration(color: JarvisColors.cyan, borderRadius: BorderRadius.circular(11)),
                    child: Center(
                      widthFactor: 1,
                      child: Text(unread > 99 ? '99+' : '$unread', style: JarvisText.monoSmall.copyWith(color: JarvisColors.void_, fontWeight: FontWeight.w700)),
                    ),
                  )
                : onActions == null
                    ? null
                    : IconButton(
                        key: ValueKey('actions-${session.sessionId}'),
                        tooltip: 'Chat options',
                        visualDensity: VisualDensity.compact,
                        icon: const Icon(Icons.more_vert, size: 18, color: JarvisColors.inkMuted),
                        onPressed: onActions,
                      ),
      ),
    );
  }
}
