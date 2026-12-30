import 'dart:convert';

import 'package:crypto/crypto.dart';

const genesisHash = '0000000000000000000000000000000000000000000000000000000000000000';
const _separator = '\u001f';

String _clean(String value) => value.replaceAll(_separator, ' ').replaceAll('\r\n', ' ').replaceAll('\n', ' ');

class AuditEntry {
  const AuditEntry({
    required this.seq,
    required this.ts,
    required this.deviceId,
    required this.sessionId,
    required this.tool,
    required this.risk,
    required this.outcome,
    required this.durationMs,
    required this.args,
    required this.summary,
    required this.prevHash,
    required this.hash,
  });

  final int seq;
  final int ts;
  final String deviceId;
  final String sessionId;
  final String tool;
  final String risk;
  final String outcome;
  final int durationMs;
  final String args;
  final String summary;
  final String prevHash;
  final String hash;

  String get canonical => [
        seq.toString(),
        ts.toString(),
        _clean(deviceId),
        _clean(sessionId),
        _clean(tool),
        _clean(risk),
        outcome,
        durationMs.toString(),
        _clean(args),
        _clean(summary),
      ].join(_separator);

  static String hashOf(String prevHash, AuditEntry entry) =>
      sha256.convert(utf8.encode('$prevHash\n${entry.canonical}')).toString();

  factory AuditEntry.chained({
    required int seq,
    required int ts,
    required String deviceId,
    required String sessionId,
    required String tool,
    required String risk,
    required String outcome,
    required int durationMs,
    required String args,
    required String summary,
    required String prevHash,
  }) {
    final draft = AuditEntry(
      seq: seq,
      ts: ts,
      deviceId: deviceId,
      sessionId: sessionId,
      tool: tool,
      risk: risk,
      outcome: outcome,
      durationMs: durationMs,
      args: args,
      summary: summary,
      prevHash: prevHash,
      hash: '',
    );
    return AuditEntry(
      seq: seq,
      ts: ts,
      deviceId: deviceId,
      sessionId: sessionId,
      tool: tool,
      risk: risk,
      outcome: outcome,
      durationMs: durationMs,
      args: args,
      summary: summary,
      prevHash: prevHash,
      hash: hashOf(prevHash, draft),
    );
  }

  factory AuditEntry.fromJson(Map<String, dynamic> json) => AuditEntry(
        seq: (json['seq'] as num).toInt(),
        ts: (json['ts'] as num).toInt(),
        deviceId: json['deviceId'] as String,
        sessionId: json['sessionId'] as String? ?? '',
        tool: json['tool'] as String,
        risk: json['risk'] as String? ?? '',
        outcome: json['outcome'] as String,
        durationMs: (json['durationMs'] as num).toInt(),
        args: json['args'] as String? ?? '',
        summary: json['summary'] as String? ?? '',
        prevHash: json['prevHash'] as String,
        hash: json['hash'] as String,
      );

  Map<String, dynamic> toJson() => {
        'seq': seq,
        'ts': ts,
        'deviceId': deviceId,
        'sessionId': sessionId,
        'tool': tool,
        'risk': risk,
        'outcome': outcome,
        'durationMs': durationMs,
        'args': args,
        'summary': summary,
        'prevHash': prevHash,
        'hash': hash,
      };
}

class ChainCheck {
  const ChainCheck({required this.ok, required this.checked, this.brokenAt, this.reason});

  final bool ok;
  final int checked;
  final int? brokenAt;
  final String? reason;
}

ChainCheck verifyChain(List<AuditEntry> entries) {
  if (entries.isEmpty) return const ChainCheck(ok: true, checked: 0);
  var prev = entries.first.seq == 0 ? genesisHash : entries.first.prevHash;
  var expected = entries.first.seq;
  var checked = 0;
  for (final entry in entries) {
    ChainCheck broken(String reason) => ChainCheck(ok: false, checked: checked, brokenAt: entry.seq, reason: reason);
    if (entry.seq != expected) return broken('sequence gap');
    if (entry.prevHash != prev) return broken('previous hash does not match the chain');
    if (AuditEntry.hashOf(prev, entry) != entry.hash) return broken('entry was altered after it was written');
    prev = entry.hash;
    expected = entry.seq + 1;
    checked++;
  }
  return ChainCheck(ok: true, checked: checked);
}

const _secretKeys = [
  'password', 'passwd', 'secret', 'token', 'apikey', 'api_key', 'auth', 'otp', 'cookie', 'credential', 'private',
];
const _contentKeys = {'text', 'body', 'content', 'data', 'message', 'value'};
const _maxArgs = 400;
const _maxSummary = 200;
const _maxValue = 80;

String _clip(String text, int max) {
  final runes = text.runes.toList();
  return runes.length <= max ? text : '${String.fromCharCodes(runes.take(max))}…';
}

String? _stripUrl(String value) {
  final match = RegExp(r'^(https?|ftp|wss?)://(.*)$').firstMatch(value);
  if (match == null) return null;
  var rest = match.group(2)!;
  final cut = rest.indexOf(RegExp(r'[?#]'));
  if (cut >= 0) rest = rest.substring(0, cut);
  final at = rest.lastIndexOf('@');
  if (at >= 0) rest = rest.substring(at + 1);
  return '${match.group(1)}://$rest';
}

bool _looksSecret(String value) {
  final compact = value.trim();
  return compact.length >= 32 && !RegExp(r'\s').hasMatch(compact) && RegExp(r'^[A-Za-z0-9\-_=+/.]+$').hasMatch(compact);
}

Object? _redact(String key, Object? value, int depth) {
  final lower = key.toLowerCase();
  if (_secretKeys.any(lower.contains)) return '[redacted]';
  if (value is String) {
    if (_contentKeys.contains(lower)) return '<${value.runes.length} chars>';
    final url = _stripUrl(value);
    if (url != null) return _clip(url, _maxValue);
    if (_looksSecret(value)) return '[redacted]';
    return _clip(value, _maxValue);
  }
  if (value is List) {
    if (depth >= 2) return '…';
    return value.take(8).map((item) => _redact(key, item, depth + 1)).toList();
  }
  if (value is Map) {
    if (depth >= 2) return '…';
    final keys = value.keys.map((k) => k.toString()).toList()..sort();
    return {for (final k in keys) k: _redact(k, value[k], depth + 1)};
  }
  return value;
}

String summarizeArgs(Map<String, dynamic> params) {
  final keys = params.keys.toList()..sort();
  final redacted = {for (final k in keys) k: _redact(k, params[k], 0)};
  return _clip(jsonEncode(redacted), _maxArgs);
}

String summarizeOutcome({required bool success, Object? data, String? error}) {
  if (!success) {
    final words = (error ?? 'failed').split(RegExp(r'\s+')).map((w) => _looksSecret(w) ? '[redacted]' : w);
    return _clip(words.join(' '), _maxSummary);
  }
  if (data is Map) {
    final keys = data.keys.map((k) => k.toString()).take(8).join(',');
    return _clip('ok keys=$keys', _maxSummary);
  }
  if (data is List) return 'ok items=${data.length}';
  return 'ok';
}
