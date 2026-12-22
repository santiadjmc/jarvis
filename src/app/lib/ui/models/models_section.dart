import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../chat/chat_controller.dart';
import '../../chat/draft_controller.dart';
import '../../core/app_config.dart';
import '../../core/app_info.dart';
import '../../models/models_controller.dart';
import '../../protocol/jarvis_protocol.dart';
import '../../services/ws/connection_controller.dart';
import '../settings_sheet.dart' show SettingsSection;
import '../theme/jarvis_theme.dart';
import 'model_picker.dart';

class ModelsSettingsSection extends ConsumerStatefulWidget {
  const ModelsSettingsSection({super.key});

  @override
  ConsumerState<ModelsSettingsSection> createState() => _ModelsSettingsSectionState();
}

class _ModelsSettingsSectionState extends ConsumerState<ModelsSettingsSection> {
  @override
  void initState() {
    super.initState();
    Future.microtask(() {
      if (!mounted) return;
      if (ref.read(connectionControllerProvider).status == ConnectionStatus.connected) {
        ref.read(modelsControllerProvider.notifier).refresh();
      }
    });
  }

  void _snack(String text) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));

  Future<void> _pickDefault() async {
    final cfg = ref.read(settingsControllerProvider);
    final choice = await showModelPicker(
      context,
      current: cfg.model,
      title: 'Default model',
      automaticHint: 'Let Jarvis pick the fast or deep model for each message',
    );
    if (choice == null || !mounted) return;
    try {
      final ref0 = await ref.read(modelsControllerProvider.notifier).validateSelection(choice.model);
      await ref.read(settingsControllerProvider.notifier).save(model: ref0 ?? '');
    } catch (e) {
      _snack(e is StateError ? e.message : '$e');
    }
    if (mounted) setState(() {});
  }

  Future<void> _editRole(String role, String? current) async {
    final choice = await showModelPicker(
      context,
      current: current,
      title: 'Model for the $role role',
      allowAutomatic: false,
    );
    final model = choice?.model;
    if (model == null || !mounted) return;
    final err = await ref.read(modelsControllerProvider.notifier).setRole(role, model);
    if (err != null) _snack(err);
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(modelsControllerProvider);
    final cfg = ref.watch(settingsControllerProvider);
    final connected = ref.watch(connectionControllerProvider.select((c) => c.status == ConnectionStatus.connected));
    final defaultName = cfg.model;
    final serverVersion = ref.watch(serverVersionProvider).asData?.value;

    return SettingsSection(
      key: const ValueKey('settings-models'),
      title: 'Models',
      icon: Icons.auto_awesome_outlined,
      children: [
        ListTile(
          key: const ValueKey('default-model'),
          contentPadding: EdgeInsets.zero,
          leading: const Icon(Icons.tune, color: JarvisColors.inkMuted),
          title: const Text('Default model', style: JarvisText.label),
          subtitle: Text(
            defaultName ?? 'Automatic — fast or deep per message',
            style: JarvisText.caption.copyWith(fontFamily: defaultName != null ? JarvisType.mono : null),
          ),
          trailing: const Icon(Icons.chevron_right, color: JarvisColors.inkFaint),
          onTap: _pickDefault,
        ),
        if (!state.supported && connected)
          const Padding(
            padding: EdgeInsets.only(top: JarvisSpace.xs, bottom: JarvisSpace.sm),
            child: Text(
              'This server is older than the app: provider status and roles are unavailable. You can still type a model name.',
              style: JarvisText.caption,
            ),
          ),
        if (state.supported) ...[
          if (serverVersion != null)
            Padding(
              padding: const EdgeInsets.only(top: JarvisSpace.xs),
              child: Text('Server $serverVersion', key: const ValueKey('models-server-version'), style: JarvisText.monoSmall),
            ),
          const SizedBox(height: JarvisSpace.sm),
          Row(children: [
            const Expanded(child: Text('PROVIDERS', style: JarvisText.monoSmall)),
            if (state.loading)
              const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 1.6))
            else
              IconButton(
                key: const ValueKey('models-refresh'),
                tooltip: 'Check providers',
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.refresh, size: 18),
                onPressed: connected ? () => ref.read(modelsControllerProvider.notifier).refresh(live: true) : null,
              ),
          ]),
          if (state.providers.isEmpty && !state.loading)
            Text(state.error ?? 'No providers reported.', style: JarvisText.caption.copyWith(color: state.error != null ? JarvisColors.danger : null)),
          for (final p in state.providers) ProviderTile(provider: p),
          const SizedBox(height: JarvisSpace.md),
          const Text('ROLES', style: JarvisText.monoSmall),
          if (state.roles != null) ...[
            for (final role in const ['fast', 'deep'])
              RoleTile(
                role: role,
                model: state.roles![role],
                canEdit: state.canEdit,
                onEdit: () => _editRole(role, state.roles![role]),
              ),
          ] else if (!state.loading)
            Text(state.error ?? 'Roles unavailable.', style: JarvisText.caption),
          if (state.roles != null && !state.canEdit)
            const Padding(
              padding: EdgeInsets.only(top: JarvisSpace.xs),
              child: Text('This API key can\'t change roles. Use an admin key, or edit them with the CLI.', style: JarvisText.caption),
            ),
          if (state.restartRequired)
            Container(
              key: const ValueKey('restart-required'),
              margin: const EdgeInsets.only(top: JarvisSpace.sm),
              padding: const EdgeInsets.all(JarvisSpace.md),
              decoration: BoxDecoration(color: JarvisSurface.warnPanel, border: Border.all(color: JarvisColors.amber)),
              child: const Text('Saved — restart the Jarvis server to apply the new roles.', style: TextStyle(color: JarvisColors.amber, fontSize: 12.5)),
            ),
          const Padding(
            padding: EdgeInsets.only(top: JarvisSpace.sm),
            child: Text('Add providers and API keys with the server CLI (jarvis providers …).', style: JarvisText.caption),
          ),
        ],
      ],
    );
  }
}

class ProviderTile extends StatelessWidget {
  const ProviderTile({super.key, required this.provider});
  final ProviderInfo provider;

  @override
  Widget build(BuildContext context) {
    final h = provider.health;
    final detail = [
      provider.type,
      if (provider.isDefault) 'default',
      HealthDot.labelFor(h.state),
      if (h.latencyMs != null && h.state == ProviderHealthState.ok) '${h.latencyMs} ms',
      if (h.modelCount != null) '${h.modelCount} models',
      if (provider.type != 'openai-compatible' && !provider.keyConfigured) 'no API key',
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        key: ValueKey('provider-${provider.id}'),
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(padding: const EdgeInsets.only(top: 5), child: HealthDot(health: h)),
          const SizedBox(width: JarvisSpace.md),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(provider.id, style: JarvisText.label.copyWith(fontFamily: JarvisType.mono)),
              Text(detail, style: JarvisText.caption),
              if (h.detail != null) Text(h.detail!, key: ValueKey('provider-detail-${provider.id}'), style: JarvisText.monoSmall.copyWith(color: JarvisColors.cyanBright)),
              if (h.error != null && h.state == ProviderHealthState.down)
                Text(h.error!, style: JarvisText.caption.copyWith(color: JarvisColors.danger), maxLines: 2, overflow: TextOverflow.ellipsis),
            ]),
          ),
        ],
      ),
    );
  }
}

class RoleTile extends StatelessWidget {
  const RoleTile({super.key, required this.role, required this.model, required this.canEdit, required this.onEdit});
  final String role;
  final String? model;
  final bool canEdit;
  final VoidCallback onEdit;

  @override
  Widget build(BuildContext context) => ListTile(
        key: ValueKey('role-$role'),
        contentPadding: EdgeInsets.zero,
        dense: true,
        leading: Icon(role == 'fast' ? Icons.bolt : Icons.psychology_outlined, color: JarvisColors.cyan, size: 20),
        title: Text(role == 'fast' ? 'Fast' : 'Deep', style: JarvisText.label),
        subtitle: Text(model ?? '—', style: JarvisText.mono),
        trailing: canEdit ? IconButton(tooltip: 'Change $role model', icon: const Icon(Icons.edit_outlined, size: 18), onPressed: onEdit) : null,
      );
}

class ConversationModelChip extends ConsumerWidget {
  const ConversationModelChip({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final conversationModel = ref.watch(chatControllerProvider.select((s) => s.model));
    final defaultModel = ref.watch(settingsControllerProvider.select((c) => c.model));
    final effective = conversationModel ?? defaultModel;
    final label = effective == null ? 'Auto' : _short(effective);
    return Semantics(
      button: true,
      label: 'Model: ${effective ?? 'automatic'}. Tap to change.',
      child: InkWell(
        key: const ValueKey('model-chip'),
        onTap: () => _choose(context, ref, effective),
        borderRadius: BorderRadius.circular(JarvisRadius.sm),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 32),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.sm),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Icon(effective == null ? Icons.auto_awesome_outlined : Icons.memory_outlined, size: 14, color: conversationModel != null ? JarvisColors.cyan : JarvisColors.inkMuted),
              const SizedBox(width: 6),
              Flexible(child: Text(label, overflow: TextOverflow.ellipsis, style: JarvisText.monoSmall.copyWith(color: conversationModel != null ? JarvisColors.cyan : JarvisColors.inkMuted))),
              const Icon(Icons.arrow_drop_down, size: 16, color: JarvisColors.inkMuted),
            ]),
          ),
        ),
      ),
    );
  }

  static String _short(String ref) {
    final i = ref.indexOf('/');
    return i > 0 && i < ref.length - 1 ? ref.substring(i + 1) : ref;
  }

  Future<void> _choose(BuildContext context, WidgetRef ref, String? current) async {
    final defaultModel = ref.read(settingsControllerProvider).model;
    final choice = await showModelPicker(
      context,
      current: current,
      title: 'Model for this chat',
      automaticLabel: defaultModel == null ? 'Automatic' : 'Default ($defaultModel)',
      automaticHint: defaultModel == null ? 'Let Jarvis pick the fast or deep model' : 'Use the model set in Settings',
      requireVision: ref.read(draftControllerProvider).hasImages,
    );
    if (choice == null || !context.mounted) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    final chat = ref.read(chatControllerProvider.notifier);
    try {
      final validated = await ref.read(modelsControllerProvider.notifier).validateSelection(choice.model, sessionId: ref.read(chatControllerProvider).sessionId);
      chat.setModel(validated);
    } catch (e) {
      messenger?.showSnackBar(SnackBar(content: Text(e is StateError ? e.message : '$e')));
    }
  }
}
