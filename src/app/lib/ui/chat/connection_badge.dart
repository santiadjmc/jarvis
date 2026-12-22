import 'package:material_ui/material_ui.dart' hide ConnectionState;

import '../../services/ws/connection_controller.dart';
import '../theme/jarvis_theme.dart';

Color latencyColor(int latencyMs) {
  if (latencyMs < 150) return JarvisColors.signal;
  if (latencyMs < 400) return JarvisColors.amber;
  return JarvisColors.danger;
}

/// Label + colour describing the connection for the app bar.
({String label, Color color, String semantics}) connectionPresentation(ConnectionState c) {
  switch (c.status) {
    case ConnectionStatus.connected:
      final ms = c.latencyMs;
      return ms == null
          ? (label: 'ONLINE', color: JarvisColors.signal, semantics: 'Connected')
          : (label: '${ms}MS', color: latencyColor(ms), semantics: 'Connected, latency $ms milliseconds');
    case ConnectionStatus.connecting:
      return (label: 'CONNECTING', color: JarvisColors.amber, semantics: 'Connecting to server');
    case ConnectionStatus.retrying:
      return (label: 'RECONNECTING', color: JarvisColors.amber, semantics: 'Connection lost, reconnecting');
    case ConnectionStatus.disconnected:
      return (label: 'OFFLINE', color: JarvisColors.danger, semantics: 'Offline');
  }
}

CoreState coreStateFor(ConnectionState c, {bool busy = false, bool speaking = false}) {
  if (c.status == ConnectionStatus.disconnected) return CoreState.offline;
  if (c.status != ConnectionStatus.connected) return CoreState.thinking;
  if (speaking) return CoreState.speaking;
  return busy ? CoreState.thinking : CoreState.idle;
}

/// Status readout for the app bar. Announced to screen readers on change.
class ConnectionBadge extends StatelessWidget {
  const ConnectionBadge({super.key, required this.connection});

  final ConnectionState connection;

  @override
  Widget build(BuildContext context) {
    final p = connectionPresentation(connection);
    return Semantics(
      liveRegion: true,
      label: p.semantics,
      child: ExcludeSemantics(child: HudReadout(label: p.label, color: p.color)),
    );
  }
}

/// Banner under the app bar when the socket is not connected.
class ConnectionBanner extends StatelessWidget {
  const ConnectionBanner({super.key, required this.connection, this.onRetry});

  final ConnectionState connection;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    if (connection.status == ConnectionStatus.connected) return const SizedBox.shrink();
    final offline = connection.status == ConnectionStatus.disconnected;
    final color = offline ? JarvisColors.danger : JarvisColors.amber;
    final text = offline
        ? 'You are offline. Messages can\'t be sent.'
        : connection.status == ConnectionStatus.connecting
            ? 'Connecting…'
            : 'Connection lost. Reconnecting automatically…';
    final detail = (connection.errorMessage ?? '').isNotEmpty ? connection.errorMessage! : null;
    return Semantics(
      liveRegion: true,
      container: true,
      child: Container(
        width: double.infinity,
        color: color.withValues(alpha: 0.10),
        padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.lg, vertical: JarvisSpace.sm),
        child: Row(
          children: [
            if (!offline)
              Padding(
                padding: const EdgeInsets.only(right: JarvisSpace.sm),
                child: SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 1.6, color: color)),
              )
            else
              Padding(
                padding: const EdgeInsets.only(right: JarvisSpace.sm),
                child: Icon(Icons.cloud_off_outlined, size: 16, color: color),
              ),
            Expanded(
              child: Text(detail == null ? text : '$text $detail',
                  style: TextStyle(color: color, fontSize: 12.5), maxLines: 2, overflow: TextOverflow.ellipsis),
            ),
            if (offline && onRetry != null)
              TextButton(
                onPressed: onRetry,
                style: TextButton.styleFrom(foregroundColor: color, minimumSize: const Size(48, 40)),
                child: const Text('Reconnect'),
              ),
          ],
        ),
      ),
    );
  }
}
