import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../protocol/jarvis_protocol.dart';
import '../../subagents/subagent_controller.dart';
import '../theme/jarvis_theme.dart';
import 'subagent_card.dart';

enum SubagentFilter {
  all('All'),
  active('Active'),
  succeeded('Succeeded'),
  failed('Failed'),
  stopped('Cancelled');

  const SubagentFilter(this.label);
  final String label;

  bool matches(SubagentRun r) => switch (this) {
        SubagentFilter.all => true,
        SubagentFilter.active => r.isActive,
        SubagentFilter.succeeded => r.status == SubagentStatus.succeeded,
        SubagentFilter.failed => r.status == SubagentStatus.failed || r.status == SubagentStatus.timeout,
        SubagentFilter.stopped => r.status == SubagentStatus.cancelled,
      };
}

Future<void> showSubagentsSheet(BuildContext context) => showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => const SubagentsSheet(),
    );

/// Recent subagent runs (from `subagent_list`, kept live by `subagent_event`) with status filters.
class SubagentsSheet extends ConsumerStatefulWidget {
  const SubagentsSheet({super.key});

  @override
  ConsumerState<SubagentsSheet> createState() => _SubagentsSheetState();
}

class _SubagentsSheetState extends ConsumerState<SubagentsSheet> {
  SubagentFilter _filter = SubagentFilter.all;
  bool _loading = true;
  String? _error;
  final Set<String> _expanded = {};

  @override
  void initState() {
    super.initState();
    Future.microtask(_load);
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await ref.read(subagentControllerProvider.notifier).refresh();
    } catch (e) {
      if (mounted) _error = e is StateError ? e.message : '$e';
    }
    if (mounted) setState(() => _loading = false);
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(subagentControllerProvider);
    final runs = [for (final id in state.order) state.runs[id]!].where(_filter.matches).toList();
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(JarvisSpace.xl, JarvisSpace.xs, JarvisSpace.md, JarvisSpace.sm),
          child: Row(children: [
            const Expanded(child: Text('Subagents', style: JarvisText.title)),
            if (_loading)
              const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
            else
              IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh), onPressed: _load),
          ]),
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.xl),
          child: Row(children: [
            for (final f in SubagentFilter.values)
              Padding(
                padding: const EdgeInsets.only(right: JarvisSpace.sm),
                child: ChoiceChip(
                  key: ValueKey('filter-${f.name}'),
                  label: Text(f.label),
                  selected: _filter == f,
                  onSelected: (_) => setState(() => _filter = f),
                ),
              ),
          ]),
        ),
        const SizedBox(height: JarvisSpace.sm),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.xl, vertical: JarvisSpace.sm),
            child: Text(_error!, style: JarvisText.caption.copyWith(color: JarvisColors.danger)),
          ),
        Flexible(
          child: runs.isEmpty
              ? Padding(
                  padding: const EdgeInsets.all(JarvisSpace.xxl),
                  child: Text(
                    _loading ? 'Loading…' : (state.runs.isEmpty ? 'No subagent runs yet.' : 'No ${_filter.label.toLowerCase()} runs.'),
                    textAlign: TextAlign.center,
                    style: JarvisText.bodySmall,
                  ),
                )
              : ListView.separated(
                  shrinkWrap: true,
                  padding: const EdgeInsets.fromLTRB(JarvisSpace.lg, JarvisSpace.sm, JarvisSpace.lg, JarvisSpace.xl),
                  itemCount: runs.length,
                  separatorBuilder: (_, _) => const SizedBox(height: JarvisSpace.sm),
                  itemBuilder: (context, i) {
                    final r = runs[i];
                    return SubagentCardBody(
                      run: r,
                      showTask: true,
                      expanded: _expanded.contains(r.runId),
                      onToggle: () => setState(() => _expanded.contains(r.runId) ? _expanded.remove(r.runId) : _expanded.add(r.runId)),
                      onCancel: () => ref.read(subagentControllerProvider.notifier).cancel(r.runId),
                    );
                  },
                ),
        ),
      ],
    );
  }
}

/// App-bar button that opens the Subagents sheet; shows a dot while runs are active.
class SubagentsButton extends ConsumerWidget {
  const SubagentsButton({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final supported = ref.watch(subagentsSupportedProvider);
    final active = ref.watch(subagentControllerProvider.select((s) => s.activeCount));
    final any = ref.watch(subagentControllerProvider.select((s) => s.runs.isNotEmpty));
    if (!supported && !any) return const SizedBox.shrink();
    return IconButton(
      key: const ValueKey('subagents-button'),
      tooltip: active > 0 ? 'Subagents ($active running)' : 'Subagents',
      onPressed: () => showSubagentsSheet(context),
      icon: Badge(
        isLabelVisible: active > 0,
        label: Text('$active'),
        backgroundColor: JarvisColors.cyan,
        textColor: JarvisColors.void_,
        child: const Icon(Icons.hub_outlined),
      ),
    );
  }
}
