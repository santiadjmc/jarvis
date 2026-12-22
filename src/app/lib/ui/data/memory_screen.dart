import 'dart:async';

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../data/data_controller.dart';
import '../../protocol/jarvis_protocol.dart';
import '../../services/ws/connection_controller.dart';
import '../format.dart';
import '../theme/jarvis_theme.dart';

class MemoryScreen extends ConsumerStatefulWidget {
  const MemoryScreen({super.key, this.now});

  final DateTime? now;

  @override
  ConsumerState<MemoryScreen> createState() => _MemoryScreenState();
}

class _MemoryScreenState extends ConsumerState<MemoryScreen> {
  final _search = TextEditingController();
  final _scroll = ScrollController();
  Timer? _debounce;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
    Future.microtask(() {
      if (mounted) unawaited(ref.read(dataControllerProvider.notifier).refresh());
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
    if (_scroll.position.maxScrollExtent - _scroll.position.pixels < 320) {
      unawaited(ref.read(dataControllerProvider.notifier).loadMore());
    }
  }

  void _onQuery(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 300), () {
      if (mounted) unawaited(ref.read(dataControllerProvider.notifier).search(value));
    });
    setState(() {});
  }

  void _clearQuery() {
    _debounce?.cancel();
    _search.clear();
    unawaited(ref.read(dataControllerProvider.notifier).search(''));
    setState(() {});
  }

  Future<void> _confirmDelete(MemoryItem memory) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        backgroundColor: JarvisColors.panelRaised,
        title: const Text('Delete this memory?'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              memory.content,
              maxLines: 5,
              overflow: TextOverflow.ellipsis,
              style: JarvisText.body.copyWith(color: JarvisColors.inkMuted),
            ),
            const SizedBox(height: JarvisSpace.md),
            const Text('Jarvis will forget it for every device that uses this key. This cannot be undone.', style: JarvisText.bodySmall),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
          TextButton(
            key: const ValueKey('confirm-delete-memory'),
            style: TextButton.styleFrom(foregroundColor: JarvisColors.danger),
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (ok == true && mounted) await ref.read(dataControllerProvider.notifier).removeMemory(memory.id);
  }

  Future<void> _confirmClear() async {
    final ok = await showDialog<bool>(context: context, builder: (_) => const DeleteAllChatsDialog());
    if (ok == true && mounted) await ref.read(dataControllerProvider.notifier).clearChats();
  }

  @override
  Widget build(BuildContext context) {
    final data = ref.watch(dataControllerProvider);
    final connection = ref.watch(connectionControllerProvider);
    final connected = connection.status == ConnectionStatus.connected;
    final admin = connection.admin;
    final canDelete = admin == true;
    final now = widget.now ?? DateTime.now();
    final memoriesBlocked = data.problem == DataProblem.unsupported || data.problem == DataProblem.forbidden;

    return Scaffold(
      appBar: AppBar(title: const Text('MEMORY & DATA')),
      body: RefreshIndicator(
        onRefresh: () => ref.read(dataControllerProvider.notifier).refresh(),
        child: ListView(
          key: const ValueKey('memory-list'),
          controller: _scroll,
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(JarvisSpace.lg),
          children: [
            if (!connected)
              const _Note(text: 'Not connected. Reconnect to see memory and data.', color: JarvisColors.amber, panel: JarvisSurface.warnPanel),
            if (data.unsupported) const _Note(key: ValueKey('update-server'), text: 'Update the Jarvis server to see memory and data here. This server does not know these requests yet.', color: JarvisColors.amber, panel: JarvisSurface.warnPanel),
            if (data.problem == DataProblem.forbidden || data.statsProblem == DataProblem.forbidden)
              const _Note(key: ValueKey('admin-needed'), text: 'Memory tools need the admin key. You can still export or delete your chats.', color: JarvisColors.amber, panel: JarvisSurface.warnPanel),
            if (data.problem == DataProblem.failed && connected)
              _Note(text: problemText(DataProblem.failed, data.problemDetail), color: JarvisColors.danger, panel: JarvisSurface.dangerPanel),
            if (data.actionError != null) _Note(key: const ValueKey('action-error'), text: data.actionError!, color: JarvisColors.danger, panel: JarvisSurface.dangerPanel),
            if (data.notice != null) _Note(key: const ValueKey('action-notice'), text: data.notice!, color: JarvisColors.signal, panel: JarvisColors.panel, icon: Icons.check_circle_outline),
            if (data.stats != null) _StatsCard(stats: data.stats!),
            const SizedBox(height: JarvisSpace.lg),
            _ChatsCard(
              data: data,
              enabled: connected && data.work == null,
              onExport: () => unawaited(ref.read(dataControllerProvider.notifier).exportChats()),
              onClear: _confirmClear,
            ),
            const SizedBox(height: JarvisSpace.xl),
            if (!memoriesBlocked) ...[
              _SearchRow(
                controller: _search,
                pinnedOnly: data.pinnedOnly,
                onChanged: _onQuery,
                onClear: _clearQuery,
                onPinned: (v) => unawaited(ref.read(dataControllerProvider.notifier).setPinnedOnly(v)),
              ),
              const SizedBox(height: JarvisSpace.md),
              if (data.loading && data.memories.isEmpty)
                const Padding(padding: EdgeInsets.all(JarvisSpace.xl), child: Center(child: CircularProgressIndicator(strokeWidth: 2)))
              else if (data.loaded && data.memories.isEmpty && data.problem == null)
                Padding(
                  padding: const EdgeInsets.all(JarvisSpace.xl),
                  child: Center(
                    child: Text(
                      data.query.isNotEmpty ? 'No memories match "${data.query}".' : (data.pinnedOnly ? 'No pinned memories.' : 'Jarvis has not saved any memories yet.'),
                      textAlign: TextAlign.center,
                      style: JarvisText.bodySmall,
                    ),
                  ),
                ),
              for (final m in data.memories)
                Padding(
                  padding: const EdgeInsets.only(bottom: JarvisSpace.sm),
                  child: MemoryCard(
                    memory: m,
                    now: now,
                    deleting: data.deleting.contains(m.id),
                    onDelete: canDelete ? () => _confirmDelete(m) : null,
                  ),
                ),
              if (data.loadingMore)
                const Padding(padding: EdgeInsets.all(JarvisSpace.lg), child: Center(child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)))),
              if (data.hasMore && !data.loadingMore)
                Center(
                  child: TextButton(
                    key: const ValueKey('memory-load-more'),
                    onPressed: () => unawaited(ref.read(dataControllerProvider.notifier).loadMore()),
                    child: const Text('Load more'),
                  ),
                ),
              if (!canDelete && data.memories.isNotEmpty && admin != null)
                const Padding(
                  padding: EdgeInsets.only(top: JarvisSpace.sm),
                  child: Text('Read-only: deleting memories needs the admin key.', textAlign: TextAlign.center, style: JarvisText.caption),
                ),
            ],
          ],
        ),
      ),
    );
  }
}

class _Note extends StatelessWidget {
  const _Note({super.key, required this.text, required this.color, required this.panel, this.icon = Icons.info_outline});

  final String text;
  final Color color;
  final Color panel;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: JarvisSpace.md),
      child: HudPanel(
        color: panel,
        borderColor: color.withValues(alpha: 0.5),
        radius: 6,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(icon, size: 18, color: color),
            const SizedBox(width: JarvisSpace.sm),
            Expanded(child: Text(text, style: JarvisText.bodySmall.copyWith(color: color))),
          ],
        ),
      ),
    );
  }
}

class _Stat extends StatelessWidget {
  const _Stat(this.label, this.value);

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(value, style: JarvisText.heading),
        const SizedBox(height: 2),
        Text(label, style: JarvisText.caption),
      ],
    );
  }
}

class _StatsCard extends StatelessWidget {
  const _StatsCard({required this.stats});

  final DataStats stats;

  @override
  Widget build(BuildContext context) {
    final m = stats.memories;
    return HudPanel(
      key: const ValueKey('data-stats'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('STORED ON THE SERVER', style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyan, letterSpacing: 1.2)),
          const SizedBox(height: JarvisSpace.md),
          Wrap(
            spacing: JarvisSpace.xl,
            runSpacing: JarvisSpace.md,
            children: [
              _Stat('memories', '${m.total}'),
              _Stat('pinned', '${m.pinned}'),
              _Stat('untrusted', '${m.untrusted}'),
              _Stat('chats', '${stats.conversations}'),
              _Stat('messages', '${stats.messages}'),
              _Stat('tasks', '${stats.tasks}'),
              _Stat('events', '${stats.events}'),
              _Stat('database', formatBytes(stats.dbSizeBytes)),
            ],
          ),
        ],
      ),
    );
  }
}

class _ChatsCard extends StatelessWidget {
  const _ChatsCard({required this.data, required this.enabled, required this.onExport, required this.onClear});

  final DataState data;
  final bool enabled;
  final VoidCallback onExport;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final working = data.work != null;
    return HudPanel(
      key: const ValueKey('data-chats'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('YOUR CHATS', style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyan, letterSpacing: 1.2)),
          const SizedBox(height: JarvisSpace.sm),
          const Text('Export every chat to a JSON file you can keep, or wipe them all from the server.', style: JarvisText.bodySmall),
          const SizedBox(height: JarvisSpace.md),
          if (working)
            Padding(
              padding: const EdgeInsets.only(bottom: JarvisSpace.md),
              child: Row(children: [
                const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                const SizedBox(width: JarvisSpace.md),
                Expanded(child: Text(data.progress ?? 'Working', key: const ValueKey('data-progress'), style: JarvisText.bodySmall)),
              ]),
            ),
          if (data.lastExport != null && !working)
            Padding(
              padding: const EdgeInsets.only(bottom: JarvisSpace.md),
              child: Text('Last export: ${data.lastExport}', key: const ValueKey('last-export'), style: JarvisText.monoSmall),
            ),
          Wrap(
            spacing: JarvisSpace.sm,
            runSpacing: JarvisSpace.sm,
            children: [
              FilledButton.icon(
                key: const ValueKey('export-chats'),
                onPressed: enabled ? onExport : null,
                icon: const Icon(Icons.ios_share, size: 18),
                label: const Text('Export all chats'),
              ),
              OutlinedButton.icon(
                key: const ValueKey('delete-all-chats'),
                style: OutlinedButton.styleFrom(foregroundColor: JarvisColors.danger, side: const BorderSide(color: JarvisColors.danger)),
                onPressed: enabled ? onClear : null,
                icon: const Icon(Icons.delete_sweep_outlined, size: 18),
                label: const Text('Delete all chats'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _SearchRow extends StatelessWidget {
  const _SearchRow({required this.controller, required this.pinnedOnly, required this.onChanged, required this.onClear, required this.onPinned});

  final TextEditingController controller;
  final bool pinnedOnly;
  final ValueChanged<String> onChanged;
  final VoidCallback onClear;
  final ValueChanged<bool> onPinned;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          header: true,
          child: Padding(
            padding: const EdgeInsets.only(bottom: JarvisSpace.md),
            child: Row(children: [
              const Icon(Icons.psychology_outlined, size: 16, color: JarvisColors.cyan),
              const SizedBox(width: JarvisSpace.sm),
              Text('MEMORIES', style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyan, letterSpacing: 1.2)),
            ]),
          ),
        ),
        TextField(
          key: const ValueKey('memory-search'),
          controller: controller,
          onChanged: onChanged,
          textInputAction: TextInputAction.search,
          decoration: InputDecoration(
            hintText: 'Search memories',
            prefixIcon: const Icon(Icons.search, size: 20),
            suffixIcon: controller.text.isEmpty
                ? null
                : IconButton(tooltip: 'Clear search', icon: const Icon(Icons.close, size: 18), onPressed: onClear),
          ),
        ),
        const SizedBox(height: JarvisSpace.sm),
        Align(
          alignment: Alignment.centerLeft,
          child: FilterChip(
            key: const ValueKey('memory-pinned-filter'),
            label: const Text('Pinned only'),
            avatar: const Icon(Icons.push_pin_outlined, size: 16),
            selected: pinnedOnly,
            onSelected: onPinned,
          ),
        ),
      ],
    );
  }
}

class MemoryCard extends StatelessWidget {
  const MemoryCard({super.key, required this.memory, required this.now, this.onDelete, this.deleting = false});

  final MemoryItem memory;
  final DateTime now;
  final VoidCallback? onDelete;
  final bool deleting;

  @override
  Widget build(BuildContext context) {
    final created = DateTime.fromMillisecondsSinceEpoch(memory.createdAt);
    return HudPanel(
      radius: 6,
      padding: const EdgeInsets.fromLTRB(14, 12, 6, 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(memory.content, maxLines: 6, overflow: TextOverflow.ellipsis, style: JarvisText.body),
                const SizedBox(height: JarvisSpace.sm),
                Wrap(
                  spacing: JarvisSpace.sm,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    if (memory.pinned) const _Tag('pinned', JarvisColors.cyan),
                    if (memory.untrusted) const _Tag('untrusted', JarvisColors.amber),
                    _Tag(memory.type, JarvisColors.inkMuted),
                    Text(formatDay(created, now), style: JarvisText.caption),
                    if (memory.source != null && memory.source!.isNotEmpty) Text(memory.source!, style: JarvisText.caption, overflow: TextOverflow.ellipsis),
                  ],
                ),
              ],
            ),
          ),
          if (onDelete != null)
            deleting
                ? const Padding(padding: EdgeInsets.all(14), child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)))
                : IconButton(
                    key: ValueKey('memory-delete-${memory.id}'),
                    tooltip: 'Delete memory',
                    constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                    icon: const Icon(Icons.delete_outline, color: JarvisColors.inkMuted),
                    onPressed: onDelete,
                  ),
        ],
      ),
    );
  }
}

class _Tag extends StatelessWidget {
  const _Tag(this.label, this.color);

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(border: Border.all(color: color.withValues(alpha: 0.6)), borderRadius: BorderRadius.circular(JarvisRadius.sm)),
      child: Text(label, style: JarvisText.monoSmall.copyWith(color: color)),
    );
  }
}

class DeleteAllChatsDialog extends StatefulWidget {
  const DeleteAllChatsDialog({super.key});

  @override
  State<DeleteAllChatsDialog> createState() => _DeleteAllChatsDialogState();
}

class _DeleteAllChatsDialogState extends State<DeleteAllChatsDialog> {
  final _controller = TextEditingController();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ready = _controller.text.trim().toUpperCase() == 'DELETE';
    return AlertDialog(
      backgroundColor: JarvisColors.panelRaised,
      title: const Text('Delete every chat?'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text(
            'All conversations are removed from the server, including the Jarvis chat, on every device that uses this key. Export them first if you want a copy. This cannot be undone.',
            style: JarvisText.bodySmall,
          ),
          const SizedBox(height: JarvisSpace.lg),
          TextField(
            key: const ValueKey('delete-all-field'),
            controller: _controller,
            autofocus: true,
            textCapitalization: TextCapitalization.characters,
            onChanged: (_) => setState(() {}),
            decoration: const InputDecoration(labelText: 'Type DELETE to confirm'),
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Cancel')),
        TextButton(
          key: const ValueKey('delete-all-confirm'),
          style: TextButton.styleFrom(foregroundColor: JarvisColors.danger),
          onPressed: ready ? () => Navigator.of(context).pop(true) : null,
          child: const Text('Delete everything'),
        ),
      ],
    );
  }
}
