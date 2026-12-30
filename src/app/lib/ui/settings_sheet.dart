import 'dart:async';

import 'package:material_ui/material_ui.dart' hide ConnectionState;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../chat/chat_controller.dart';
import '../core/app_config.dart';
import '../core/app_info.dart';
import '../services/automation/system_assistant_service.dart';
import '../services/ws/connection_controller.dart';
import 'alerts/alert_health_card.dart';
import 'autonomy/autonomy_control.dart';
import 'chat/connection_badge.dart';
import 'control/permissions_center.dart';
import 'models/models_section.dart';
import 'server_address.dart';
import 'setup_screen.dart' show InsecureLanSwitch;
import 'theme/jarvis_theme.dart';

class SettingsSheet extends ConsumerStatefulWidget {
  const SettingsSheet({super.key});

  @override
  ConsumerState<SettingsSheet> createState() => _SettingsSheetState();
}

class _SettingsSheetState extends ConsumerState<SettingsSheet> {
  late final TextEditingController _hostController;
  late final TextEditingController _keyController;
  late final TextEditingController _nameController;
  bool _assistantSupported = false;
  bool _isDefaultAssistant = false;
  bool _allowInsecure = false;
  bool _connectingGoogle = false;
  String? _hostError;
  bool _showKey = false;

  @override
  void initState() {
    super.initState();
    final cfg = ref.read(settingsControllerProvider);
    _hostController = TextEditingController(text: cfg.host);
    _keyController = TextEditingController(text: cfg.apiKey ?? '');
    _nameController = TextEditingController(text: cfg.deviceName ?? '');
    _allowInsecure = cfg.allowInsecureWs;
    unawaited(_loadAssistantStatus());
  }

  @override
  void dispose() {
    _hostController.dispose();
    _keyController.dispose();
    _nameController.dispose();
    super.dispose();
  }

  Future<void> _saveAndMaybeReconnect() async {
    final host = _hostController.text.trim();
    final key = _keyController.text.trim();
    final name = _nameController.text.trim();

    final check = checkServerAddress(host, allowInsecure: _allowInsecure);
    if (host.isNotEmpty && !check.isValid) {
      setState(() => _hostError = check.error);
      return;
    }

    final previous = ref.read(settingsControllerProvider);
    final notifier = ref.read(settingsControllerProvider.notifier);
    await notifier.save(
      host: host.isEmpty ? null : host,
      apiKey: key.isEmpty ? null : key,
      deviceName: name.isEmpty ? null : name,
      allowInsecureWs: _allowInsecure,
    );

    final connection = ref.read(connectionControllerProvider.notifier);
    final cfg = ref.read(settingsControllerProvider);
    final notConnected = ref.read(connectionControllerProvider).status != ConnectionStatus.connected;
    if (cfg.isConfigured &&
        (previous.host != cfg.host ||
            previous.apiKey != cfg.apiKey ||
            previous.allowInsecureWs != cfg.allowInsecureWs ||
            notConnected)) {
      await connection.disconnect();
      await connection.connect(cfg.host, cfg.apiKey!);
    }
    if (mounted) Navigator.of(context).pop();
  }

  Future<void> _disconnect() async {
    await ref.read(connectionControllerProvider.notifier).disconnect();
    if (mounted) Navigator.of(context).pop();
  }

  Future<void> _resetConversation() async {
    await ref.read(chatControllerProvider.notifier).reset();
    if (mounted) Navigator.of(context).pop();
  }

  Future<void> _loadAssistantStatus() async {
    final supported = await SystemAssistantService.isSupported();
    final isDefault = supported ? await SystemAssistantService.isDefaultAssistant() : false;
    if (mounted) {
      setState(() {
        _assistantSupported = supported;
        _isDefaultAssistant = isDefault;
      });
    }
  }

  /// Asks the server for a one-time Google connect link and opens it in the
  /// browser. The server only starts the OAuth flow for loopback requests or
  /// with a token it issued, so /oauth/google/start can't be opened directly.
  Future<void> _connectGoogle() async {
    if (_connectingGoogle) return;
    setState(() => _connectingGoogle = true);
    final messenger = ScaffoldMessenger.maybeOf(context);
    try {
      final value = await ref.read(connectionControllerProvider.notifier).requestConfig('googleConnectUrl');
      if (value is! String || value.isEmpty) throw StateError('The server did not return a connect link.');
      final cfg = ref.read(settingsControllerProvider);
      final url = ConnectionController.serverUrl(cfg.host, value, allowInsecure: cfg.allowInsecureWs);
      if (!await launchUrl(url, mode: LaunchMode.externalApplication)) {
        throw StateError('Could not open a browser.');
      }
    } catch (e) {
      final message = e is StateError ? e.message : '$e';
      messenger?.showSnackBar(SnackBar(content: Text('Google connect failed: $message')));
    } finally {
      if (mounted) setState(() => _connectingGoogle = false);
    }
  }

  Future<void> _requestDefaultAssistant() async {
    await SystemAssistantService.requestDefaultAssistant();
    await Future<void>.delayed(const Duration(milliseconds: 500));
    await _loadAssistantStatus();
  }

  @override
  Widget build(BuildContext context) {
    final connection = ref.watch(connectionControllerProvider);
    final cfg = ref.watch(settingsControllerProvider);
    final connected = connection.status == ConnectionStatus.connected;
    final presentation = connectionPresentation(connection);

    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(JarvisSpace.xl, JarvisSpace.xs, JarvisSpace.xl, JarvisSpace.md),
            child: Row(
              children: [
                const Expanded(child: Text('Settings', style: JarvisText.title)),
                HudReadout(label: presentation.label, color: presentation.color),
              ],
            ),
          ),
          const Divider(),
          Flexible(
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.fromLTRB(JarvisSpace.xl, JarvisSpace.lg, JarvisSpace.xl, JarvisSpace.lg),
              children: [
                SettingsSection(
                  title: 'Connection',
                  icon: Icons.lan_outlined,
                  children: [
                    TextField(
                      controller: _hostController,
                      keyboardType: TextInputType.url,
                      autocorrect: false,
                      enableSuggestions: false,
                      onChanged: (_) {
                        if (_hostError != null) setState(() => _hostError = null);
                      },
                      style: const TextStyle(color: JarvisColors.ink, fontFamily: JarvisType.mono, fontSize: 14),
                      decoration: InputDecoration(
                        labelText: 'Server',
                        hintText: 'jarvis.example.com:3000',
                        prefixIcon: const Icon(Icons.dns_outlined),
                        errorText: _hostError,
                        errorMaxLines: 3,
                      ),
                    ),
                    const SizedBox(height: 6),
                    InsecureLanSwitch(
                      value: _allowInsecure,
                      onChanged: (value) => setState(() {
                        _allowInsecure = value;
                        _hostError = null;
                      }),
                    ),
                    const SizedBox(height: JarvisSpace.sm),
                    TextField(
                      controller: _keyController,
                      obscureText: !_showKey,
                      autocorrect: false,
                      enableSuggestions: false,
                      style: const TextStyle(color: JarvisColors.ink, fontFamily: JarvisType.mono, fontSize: 14),
                      decoration: InputDecoration(
                        labelText: 'API key',
                        prefixIcon: const Icon(Icons.key_outlined),
                        suffixIcon: IconButton(
                          tooltip: _showKey ? 'Hide API key' : 'Show API key',
                          icon: Icon(_showKey ? Icons.visibility_off_outlined : Icons.visibility_outlined),
                          onPressed: () => setState(() => _showKey = !_showKey),
                        ),
                      ),
                    ),
                    const SizedBox(height: JarvisSpace.md),
                    TextField(
                      controller: _nameController,
                      style: const TextStyle(color: JarvisColors.ink),
                      decoration: const InputDecoration(
                        labelText: 'Device name',
                        hintText: 'e.g. Phone, Laptop',
                        prefixIcon: Icon(Icons.smartphone),
                      ),
                    ),
                  ],
                ),
                const ModelsSettingsSection(),
                SettingsSection(
                  title: 'Voice',
                  icon: Icons.mic_none,
                  children: [
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      title: const Text('Voice replies', style: JarvisText.label),
                      subtitle: const Text('Speak responses aloud when you talk to Jarvis', style: JarvisText.caption),
                      value: cfg.voiceReplies,
                      onChanged: (value) => ref.read(settingsControllerProvider.notifier).save(voiceReplies: value),
                    ),
                  ],
                ),
                SettingsSection(
                  title: 'Safety',
                  icon: Icons.shield_outlined,
                  children: [
                    const AutonomyControl(),
                    ListTile(
                      key: const ValueKey('open-permissions-center'),
                      contentPadding: EdgeInsets.zero,
                      leading: const Icon(Icons.verified_user_outlined, color: JarvisColors.inkMuted),
                      title: const Text('Permissions & control', style: JarvisText.label),
                      subtitle: const Text('Kill switch, capabilities and what Jarvis did on this phone', style: JarvisText.caption),
                      trailing: const Icon(Icons.chevron_right, color: JarvisColors.inkMuted),
                      onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const PermissionsCenterScreen())),
                    ),
                  ],
                ),
                const SettingsSection(
                  title: 'Critical alerts',
                  icon: Icons.notification_important_outlined,
                  children: [AlertHealthCard()],
                ),
                SettingsSection(
                  title: 'Integrations',
                  icon: Icons.extension_outlined,
                  children: [
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: const Icon(Icons.account_circle_outlined, color: JarvisColors.inkMuted),
                      title: const Text('Google account', style: JarvisText.label),
                      subtitle: const Text('Connect Gmail, Calendar and Drive in your browser', style: JarvisText.caption),
                      trailing: TextButton(
                        onPressed: connected && !_connectingGoogle ? _connectGoogle : null,
                        child: Text(_connectingGoogle ? 'Opening…' : 'Connect'),
                      ),
                    ),
                    if (_assistantSupported)
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        leading: Icon(
                          _isDefaultAssistant ? Icons.check_circle : Icons.assistant_outlined,
                          color: _isDefaultAssistant ? JarvisColors.signal : JarvisColors.inkMuted,
                        ),
                        title: const Text('System assistant', style: JarvisText.label),
                        subtitle: Text(
                          _isDefaultAssistant
                              ? 'Jarvis opens on long-press-home / the assist gesture'
                              : 'Set Jarvis as the default digital assistant app',
                          style: JarvisText.caption,
                        ),
                        trailing: _isDefaultAssistant
                            ? null
                            : TextButton(onPressed: _requestDefaultAssistant, child: const Text('Set')),
                      ),
                  ],
                ),
                SettingsSection(
                  title: 'Session',
                  icon: Icons.history,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: _resetConversation,
                            icon: const Icon(Icons.delete_sweep_outlined),
                            label: const Text('Reset chat'),
                          ),
                        ),
                        const SizedBox(width: JarvisSpace.sm),
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: _disconnect,
                            icon: const Icon(Icons.power_settings_new),
                            label: const Text('Disconnect'),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
                const AboutSection(),
              ],
            ),
          ),
          const Divider(),
          Padding(
            padding: const EdgeInsets.fromLTRB(JarvisSpace.xl, JarvisSpace.md, JarvisSpace.xl, JarvisSpace.xl),
            child: SizedBox(
              height: 50,
              child: FilledButton.icon(
                onPressed: _saveAndMaybeReconnect,
                icon: const Icon(Icons.check),
                label: const Text('Save'),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// A titled group of related settings.
class SettingsSection extends StatelessWidget {
  const SettingsSection({super.key, required this.title, required this.icon, required this.children});

  final String title;
  final IconData icon;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: JarvisSpace.lg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(
            header: true,
            child: Padding(
              padding: const EdgeInsets.only(bottom: JarvisSpace.md),
              child: Row(children: [
                Icon(icon, size: 16, color: JarvisColors.cyan),
                const SizedBox(width: JarvisSpace.sm),
                Text(title.toUpperCase(), style: JarvisText.overline),
              ]),
            ),
          ),
          ...children,
        ],
      ),
    );
  }
}

class AboutSection extends ConsumerWidget {
  const AboutSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final app = ref.watch(appVersionProvider);
    final server = ref.watch(serverVersionProvider);
    final connected = ref.watch(connectionControllerProvider.select((c) => c.status == ConnectionStatus.connected));
    final appLabel = app.asData?.value.label ?? (app.hasError ? 'Unknown' : '…');
    final serverLabel = !connected
        ? 'Not connected'
        : server.isLoading
            ? '…'
            : (server.asData?.value ?? 'Not reported');

    Widget row(Key key, IconData icon, String title, String value) => ListTile(
          key: key,
          contentPadding: EdgeInsets.zero,
          dense: true,
          leading: Icon(icon, color: JarvisColors.inkMuted, size: 20),
          title: Text(title, style: JarvisText.label),
          trailing: Text(value, style: JarvisText.mono),
        );

    return SettingsSection(
      key: const ValueKey('settings-about'),
      title: 'About',
      icon: Icons.info_outline,
      children: [
        row(const ValueKey('about-app-version'), Icons.smartphone_outlined, 'App version', appLabel),
        row(const ValueKey('about-server-version'), Icons.dns_outlined, 'Server version', serverLabel),
        ListTile(
          key: const ValueKey('about-licenses'),
          contentPadding: EdgeInsets.zero,
          dense: true,
          leading: const Icon(Icons.description_outlined, color: JarvisColors.inkMuted, size: 20),
          title: const Text('Open-source licenses', style: JarvisText.label),
          trailing: const Icon(Icons.chevron_right, color: JarvisColors.inkFaint),
          onTap: () => showLicensePage(
            context: context,
            applicationName: 'Jarvis',
            applicationVersion: app.asData?.value.label,
          ),
        ),
      ],
    );
  }
}
