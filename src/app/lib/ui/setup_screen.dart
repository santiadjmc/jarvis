import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/app_config.dart';
import '../services/ws/connection_controller.dart';
import 'server_address.dart';
import 'theme/jarvis_theme.dart';

class SetupScreen extends ConsumerStatefulWidget {
  const SetupScreen({super.key});

  @override
  ConsumerState<SetupScreen> createState() => _SetupScreenState();
}

class _SetupScreenState extends ConsumerState<SetupScreen> {
  late final TextEditingController _hostController;
  late final TextEditingController _keyController;
  late final TextEditingController _nameController;
  String? _validationError;
  String? _hostError;
  bool _allowInsecure = false;
  bool _showKey = false;
  bool _submitted = false;

  @override
  void initState() {
    super.initState();
    final cfg = ref.read(settingsControllerProvider);
    _hostController = TextEditingController(text: cfg.host);
    _keyController = TextEditingController(text: cfg.apiKey ?? '');
    _nameController = TextEditingController(text: cfg.deviceName ?? '');
    _allowInsecure = cfg.allowInsecureWs;
  }

  @override
  void dispose() {
    _hostController.dispose();
    _keyController.dispose();
    _nameController.dispose();
    super.dispose();
  }

  Future<void> _connect() async {
    final host = _hostController.text.trim();
    final key = _keyController.text.trim();
    final name = _nameController.text.trim();
    _submitted = true;
    final check = checkServerAddress(host, allowInsecure: _allowInsecure);
    if (!check.isValid || key.isEmpty) {
      setState(() {
        _hostError = check.error;
        _validationError = check.isValid ? 'Enter the API key' : null;
      });
      return;
    }
    await ref
        .read(settingsControllerProvider.notifier)
        .save(deviceName: name.isEmpty ? null : name, allowInsecureWs: _allowInsecure);
    if (!mounted) return;
    setState(() {
      _hostError = null;
      _validationError = null;
    });

    final ok = await ref.read(connectionControllerProvider.notifier).connect(host, key);
    if (mounted && !ok && ref.read(connectionControllerProvider).status != ConnectionStatus.retrying) {
      setState(() => _validationError = ref.read(connectionControllerProvider).errorMessage ?? 'Could not reach that server.');
    }
  }

  @override
  Widget build(BuildContext context) {
    final connection = ref.watch(connectionControllerProvider);
    final status = connection.status;
    final busy = status == ConnectionStatus.connecting || status == ConnectionStatus.connected;
    final connected = status == ConnectionStatus.connected;

    return Scaffold(
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(JarvisSpace.xxl),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 440),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                ReactorCore(
                  size: 88,
                  active: connected,
                  color: connected ? JarvisColors.signal : JarvisColors.cyan,
                  icon: connected ? Icons.check : null,
                ),
                const SizedBox(height: 28),
                const Text(
                  'JARVIS',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    fontFamily: JarvisType.display,
                    fontSize: 30,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 2,
                    color: JarvisColors.ink,
                  ),
                ),
                const SizedBox(height: 6),
                const Text(
                  'Connect to your server to get started',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: JarvisColors.inkMuted, fontSize: 13.5),
                ),
                const SizedBox(height: 36),
                TextField(
                  controller: _hostController,
                  keyboardType: TextInputType.url,
                  textInputAction: TextInputAction.next,
                  autocorrect: false,
                  enableSuggestions: false,
                  autofillHints: const [AutofillHints.url],
                  onChanged: (_) {
                    if (_submitted) {
                      setState(() => _hostError = checkServerAddress(_hostController.text, allowInsecure: _allowInsecure).error);
                    }
                  },
                  style: const TextStyle(color: JarvisColors.ink, fontFamily: JarvisType.mono, fontSize: 14),
                  decoration: InputDecoration(
                    labelText: 'Server',
                    prefixIcon: const Icon(Icons.dns_outlined),
                    hintText: 'jarvis.example.com:3000',
                    helperText: 'Encrypted wss:// is used unless you include ws:// and allow insecure LAN.',
                    helperMaxLines: 2,
                    errorText: _hostError,
                    errorMaxLines: 3,
                  ),
                ),
                const SizedBox(height: 6),
                InsecureLanSwitch(
                  value: _allowInsecure,
                  onChanged: (value) => setState(() {
                    _allowInsecure = value;
                    if (_submitted) _hostError = checkServerAddress(_hostController.text, allowInsecure: value).error;
                  }),
                ),
                const SizedBox(height: 14),
                TextField(
                  controller: _keyController,
                  obscureText: !_showKey,
                  textInputAction: TextInputAction.next,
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
                const SizedBox(height: 14),
                TextField(
                  controller: _nameController,
                  textInputAction: TextInputAction.done,
                  onSubmitted: (_) => busy ? null : _connect(),
                  style: const TextStyle(color: JarvisColors.ink),
                  decoration: const InputDecoration(
                    labelText: 'Device name',
                    prefixIcon: Icon(Icons.smartphone_outlined),
                    hintText: 'e.g. Phone, Laptop',
                  ),
                ),
                const SizedBox(height: 22),
                SizedBox(
                  height: 50,
                  child: FilledButton.icon(
                    onPressed: busy ? null : _connect,
                    icon: status == ConnectionStatus.connecting
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2, color: JarvisColors.void_),
                          )
                        : Icon(connected ? Icons.check : Icons.power_settings_new),
                    label: Text(status == ConnectionStatus.connecting
                        ? 'Connecting'
                        : connected
                            ? 'Connected'
                            : 'Connect'),
                    style: FilledButton.styleFrom(
                      backgroundColor: connected ? JarvisColors.signal : JarvisColors.cyan,
                    ),
                  ),
                ),
                if (_validationError != null) ...[
                  const SizedBox(height: 14),
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      _validationError!,
                      textAlign: TextAlign.center,
                      style: const TextStyle(color: JarvisColors.danger, fontSize: 13),
                    ),
                  ),
                ],
                if (status == ConnectionStatus.retrying) ...[
                  const SizedBox(height: 14),
                  HudPanel(
                    borderColor: JarvisColors.amber,
                    color: JarvisColors.amber.withValues(alpha: 0.06),
                    child: Column(
                      children: [
                        const Row(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: [
                            SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2, color: JarvisColors.amber),
                            ),
                            SizedBox(width: 10),
                            Text('Retrying connection…', style: TextStyle(color: JarvisColors.amber, fontSize: 13)),
                          ],
                        ),
                        if ((connection.errorMessage ?? '').isNotEmpty) ...[
                          const SizedBox(height: 8),
                          Text(
                            connection.errorMessage!,
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: JarvisColors.inkMuted, fontSize: 12),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Opt-in for plain `ws://` on a trusted local network. Off by default.
class InsecureLanSwitch extends StatelessWidget {
  const InsecureLanSwitch({super.key, required this.value, required this.onChanged});

  final bool value;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    return SwitchListTile(
      contentPadding: EdgeInsets.zero,
      title: const Text('Insecure LAN (ws://)', style: TextStyle(fontSize: 14, color: JarvisColors.ink)),
      subtitle: Text(
        value
            ? 'Unencrypted: your API key and messages can be read or altered by anyone on this network'
            : 'Off: connects with encrypted wss:// only',
        style: TextStyle(fontSize: 12, color: value ? JarvisColors.danger : JarvisColors.inkMuted),
      ),
      activeThumbColor: JarvisColors.danger,
      value: value,
      onChanged: onChanged,
    );
  }
}
