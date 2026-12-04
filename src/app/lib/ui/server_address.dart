/// Result of checking the "Server" field before trying to connect.
class ServerAddressCheck {
  const ServerAddressCheck.ok({this.warning}) : error = null;
  const ServerAddressCheck.invalid(this.error) : warning = null;

  final String? error;
  final String? warning;
  bool get isValid => error == null;
}

/// Validates a server address as typed by the user. Accepts `host`,
/// `host:port`, and `ws(s)://` / `http(s)://` URLs with an optional sub-path.
/// Pure so it can be unit-tested and reused by setup and settings.
ServerAddressCheck checkServerAddress(String input, {required bool allowInsecure}) {
  final value = input.trim();
  if (value.isEmpty) {
    return const ServerAddressCheck.invalid('Enter the server address, e.g. jarvis.example.com:3000');
  }
  if (RegExp(r'\s').hasMatch(value)) {
    return const ServerAddressCheck.invalid('The address can\'t contain spaces.');
  }
  final hasScheme = RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://').hasMatch(value);
  final scheme = hasScheme ? value.substring(0, value.indexOf('://')).toLowerCase() : null;
  if (scheme != null && !const {'ws', 'wss', 'http', 'https'}.contains(scheme)) {
    return ServerAddressCheck.invalid('Unsupported scheme "$scheme://". Use wss:// or https://.');
  }
  final insecure = scheme == 'ws' || scheme == 'http';
  if (insecure && !allowInsecure) {
    return const ServerAddressCheck.invalid(
      'Plain ws:// is blocked. Use wss://, or turn on "Insecure LAN" for a trusted network.',
    );
  }
  Uri uri;
  try {
    uri = Uri.parse(hasScheme ? value : 'wss://$value');
  } on FormatException {
    return const ServerAddressCheck.invalid('That doesn\'t look like a valid address.');
  }
  if (uri.host.isEmpty) {
    return const ServerAddressCheck.invalid('That doesn\'t look like a valid address.');
  }
  if (uri.hasPort && (uri.port < 1 || uri.port > 65535)) {
    return const ServerAddressCheck.invalid('The port must be between 1 and 65535.');
  }
  if (insecure || (!hasScheme && allowInsecure)) {
    return const ServerAddressCheck.ok(warning: 'Unencrypted connection: only use this on a network you trust.');
  }
  return const ServerAddressCheck.ok();
}
