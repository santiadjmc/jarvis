import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/ui/server_address.dart';

void main() {
  ServerAddressCheck check(String v, {bool insecure = false}) => checkServerAddress(v, allowInsecure: insecure);

  test('empty is rejected with guidance', () {
    expect(check('  ').error, contains('Enter the server address'));
  });

  test('bare host and host:port are valid (wss by default)', () {
    expect(check('jarvis.example.com').isValid, isTrue);
    expect(check('jarvis.example.com:3000').warning, isNull);
  });

  test('wss and https URLs with sub-paths are valid', () {
    expect(check('wss://example.com/jarvis/').isValid, isTrue);
    expect(check('https://example.com').isValid, isTrue);
  });

  test('ws:// is blocked unless insecure LAN is on, then warns', () {
    expect(check('ws://192.168.1.2:3000').error, contains('blocked'));
    final ok = check('ws://192.168.1.2:3000', insecure: true);
    expect(ok.isValid, isTrue);
    expect(ok.warning, isNotNull);
    expect(check('192.168.1.2:3000', insecure: true).warning, isNotNull);
  });

  test('bad scheme, spaces and ports are rejected', () {
    expect(check('ftp://example.com').error, contains('Unsupported scheme'));
    expect(check('exa mple.com').error, contains('spaces'));
    expect(check('example.com:99999').error, contains('port'));
    expect(check('wss://').error, isNotNull);
  });
}
