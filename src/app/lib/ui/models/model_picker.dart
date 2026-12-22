import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../models/models_controller.dart';
import '../../protocol/jarvis_protocol.dart';
import '../../services/attachments/attachment_rules.dart';
import '../theme/jarvis_theme.dart';

class ModelChoice {
  const ModelChoice(this.model);
  final String? model;
}

String formatContext(int tokens) {
  if (tokens >= 1000000) return '${(tokens / 1000000).toStringAsFixed(tokens % 1000000 == 0 ? 0 : 1)}M ctx';
  if (tokens >= 1000) return '${(tokens / 1000).round()}k ctx';
  return '$tokens ctx';
}

List<ModelInfo> filterModels(List<ModelInfo> models, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return models;
  return models
      .where((m) => [m.ref, m.displayName, m.alias ?? '', m.provider].any((f) => f.toLowerCase().contains(q)))
      .toList();
}

Future<ModelChoice?> showModelPicker(
  BuildContext context, {
  required String? current,
  String title = 'Choose a model',
  String automaticLabel = 'Automatic',
  String automaticHint = 'Let Jarvis pick the fast or deep model',
  bool allowAutomatic = true,
  bool requireVision = false,
}) {
  return showModalBottomSheet<ModelChoice>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (_) => ModelPickerSheet(
      current: current,
      title: title,
      automaticLabel: automaticLabel,
      automaticHint: automaticHint,
      allowAutomatic: allowAutomatic,
      requireVision: requireVision,
    ),
  );
}

class ModelPickerSheet extends ConsumerStatefulWidget {
  const ModelPickerSheet({
    super.key,
    required this.current,
    this.title = 'Choose a model',
    this.automaticLabel = 'Automatic',
    this.automaticHint = 'Let Jarvis pick the fast or deep model',
    this.allowAutomatic = true,
    this.requireVision = false,
  });

  final bool requireVision;
  final String? current;
  final String title;
  final String automaticLabel;
  final String automaticHint;
  final bool allowAutomatic;

  @override
  ConsumerState<ModelPickerSheet> createState() => _ModelPickerSheetState();
}

class _ModelPickerSheetState extends ConsumerState<ModelPickerSheet> {
  final _search = TextEditingController();
  String _query = '';

  @override
  void initState() {
    super.initState();
    final s = ref.read(modelsControllerProvider);
    if (!s.loadedOnce) Future.microtask(() => ref.read(modelsControllerProvider.notifier).refresh());
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool _isCurrent(ModelInfo m) => widget.current != null && (widget.current == m.ref || widget.current == m.alias);

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(modelsControllerProvider);
    final filtered = filterModels(state.models.where((m) => !m.isEmbedding).toList(), _query);
    final groups = <String, List<ModelInfo>>{};
    for (final m in filtered) {
      (groups[m.provider] ??= []).add(m);
    }
    final typed = _query.trim();
    final offerCustom = typed.isNotEmpty && !state.supported && !filtered.any((m) => m.ref == typed);

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(JarvisSpace.xl, JarvisSpace.xs, JarvisSpace.md, JarvisSpace.sm),
            child: Row(children: [
              Expanded(child: Text(widget.title, style: JarvisText.title)),
              if (state.loading)
                const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
              else
                IconButton(
                  tooltip: 'Refresh models',
                  icon: const Icon(Icons.refresh),
                  onPressed: () => ref.read(modelsControllerProvider.notifier).refresh(live: true),
                ),
            ]),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.xl),
            child: TextField(
              key: const ValueKey('model-search'),
              controller: _search,
              onChanged: (v) => setState(() => _query = v),
              autocorrect: false,
              style: const TextStyle(color: JarvisColors.ink),
              decoration: InputDecoration(
                hintText: state.supported ? 'Search models' : 'Search or type a model name',
                prefixIcon: const Icon(Icons.search),
              ),
            ),
          ),
          const SizedBox(height: JarvisSpace.sm),
          Flexible(
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.fromLTRB(JarvisSpace.md, 0, JarvisSpace.md, JarvisSpace.lg),
              children: [
                if (widget.allowAutomatic && typed.isEmpty)
                  _ModelTile(
                    key: const ValueKey('model-automatic'),
                    title: widget.automaticLabel,
                    subtitle: widget.automaticHint,
                    selected: widget.current == null,
                    icon: Icons.auto_awesome_outlined,
                    onTap: () => Navigator.of(context).pop(const ModelChoice(null)),
                  ),
                if (offerCustom)
                  _ModelTile(
                    key: const ValueKey('model-custom'),
                    title: 'Use "$typed"',
                    subtitle: 'This server can\'t list models; the name is sent as typed',
                    selected: false,
                    icon: Icons.edit_outlined,
                    onTap: () => Navigator.of(context).pop(ModelChoice(typed)),
                  ),
                if (state.error != null)
                  Padding(
                    padding: const EdgeInsets.all(JarvisSpace.md),
                    child: Text(state.error!, style: JarvisText.caption.copyWith(color: JarvisColors.danger)),
                  ),
                for (final entry in groups.entries) ...[
                  _ProviderHeader(provider: entry.key, info: state.providers.where((p) => p.id == entry.key).firstOrNull),
                  for (final m in entry.value)
                    _ModelTile(
                      key: ValueKey('model-${m.ref}'),
                      title: m.alias ?? m.displayName,
                      subtitle: widget.requireVision && lacksVision(m.capabilities) ? 'No image support' : _subtitle(m),
                      selected: _isCurrent(m),
                      icon: Icons.memory_outlined,
                      onTap: widget.requireVision && lacksVision(m.capabilities) ? null : () => Navigator.of(context).pop(ModelChoice(m.ref)),
                    ),
                ],
                if (groups.isEmpty && !offerCustom && !state.loading)
                  Padding(
                    padding: const EdgeInsets.all(JarvisSpace.xl),
                    child: Text(
                      state.models.isEmpty ? 'No models reported by the server yet.' : 'No model matches "$typed".',
                      textAlign: TextAlign.center,
                      style: JarvisText.bodySmall,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  static String _subtitle(ModelInfo m) {
    final bits = <String>[
      if (m.alias != null && m.alias != m.displayName) m.model,
      if (m.contextWindow != null) formatContext(m.contextWindow!),
      ...m.capabilities.where((c) => c != 'chat'),
      if (m.discovered) 'discovered',
    ];
    if (bits.isEmpty) return m.provider.isEmpty ? 'Available on the server' : m.ref;
    return bits.join(' · ');
  }
}

class _ProviderHeader extends StatelessWidget {
  const _ProviderHeader({required this.provider, this.info});
  final String provider;
  final ProviderInfo? info;

  @override
  Widget build(BuildContext context) {
    final name = provider.isEmpty ? 'Server models' : provider;
    return Padding(
      padding: const EdgeInsets.fromLTRB(JarvisSpace.md, JarvisSpace.lg, JarvisSpace.md, JarvisSpace.xs),
      child: Row(children: [
        if (info != null) ...[HealthDot(health: info!.health), const SizedBox(width: JarvisSpace.sm)],
        Text(name.toUpperCase(), style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyan, letterSpacing: 1.1)),
      ]),
    );
  }
}

class _ModelTile extends StatelessWidget {
  const _ModelTile({super.key, required this.title, required this.subtitle, required this.selected, required this.icon, required this.onTap});

  final String title;
  final String subtitle;
  final bool selected;
  final IconData icon;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Opacity(
        opacity: onTap == null ? 0.45 : 1,
        child: ListTile(
        onTap: onTap,
        enabled: onTap != null,
        selected: selected,
        selectedColor: JarvisColors.cyan,
        leading: Icon(icon, size: 20, color: selected ? JarvisColors.cyan : JarvisColors.inkMuted),
        title: Text(title, style: JarvisText.label.copyWith(fontFamily: JarvisType.mono, fontSize: 13), overflow: TextOverflow.ellipsis),
        subtitle: Text(subtitle, style: JarvisText.caption, overflow: TextOverflow.ellipsis),
        trailing: selected ? const Icon(Icons.check, color: JarvisColors.cyan, size: 18) : null,
      ),
      );
}

class HealthDot extends StatelessWidget {
  const HealthDot({super.key, required this.health});
  final ProviderHealth health;

  static Color colorFor(ProviderHealthState s) => switch (s) {
        ProviderHealthState.ok => JarvisColors.signal,
        ProviderHealthState.down => JarvisColors.danger,
        ProviderHealthState.disabled => JarvisColors.inkFaint,
        ProviderHealthState.unknown => JarvisColors.amber,
      };

  static String labelFor(ProviderHealthState s) => switch (s) {
        ProviderHealthState.ok => 'healthy',
        ProviderHealthState.down => 'unreachable',
        ProviderHealthState.disabled => 'disabled',
        ProviderHealthState.unknown => 'unknown',
      };

  @override
  Widget build(BuildContext context) => Semantics(
        label: 'Provider ${labelFor(health.state)}',
        child: Container(width: 9, height: 9, decoration: BoxDecoration(shape: BoxShape.circle, color: colorFor(health.state))),
      );
}
