import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/app_config.dart';
import '../ws/connection_controller.dart';

class UploadedAttachment {
  const UploadedAttachment({required this.ref, required this.name, required this.mime, required this.size});

  final String ref;
  final String name;
  final String mime;
  final int size;
}

class AttachmentException implements Exception {
  const AttachmentException(this.code, this.message);

  final String code;
  final String message;

  @override
  String toString() => message;
}

abstract interface class AttachmentTransport {
  Future<UploadedAttachment> upload(String name, String mime, Uint8List bytes);
  Future<Uint8List> fetch(String ref);
}

class HttpAttachmentTransport implements AttachmentTransport {
  HttpAttachmentTransport({
    required this.host,
    required this.apiKey,
    required this.allowInsecure,
    HttpClient Function()? clientFactory,
    this.timeout = const Duration(minutes: 2),
  }) : _clientFactory = clientFactory ?? HttpClient.new;

  final String host;
  final String apiKey;
  final bool allowInsecure;
  final Duration timeout;
  final HttpClient Function() _clientFactory;

  static final _validRef = RegExp(r'^[A-Za-z0-9_-]{1,128}$');

  Uri _base() => ConnectionController.serverUrl(host, '/api/attachments', allowInsecure: allowInsecure);

  static String encodeName(String name) {
    final out = StringBuffer();
    for (final byte in utf8.encode(name)) {
      final c = byte;
      final plain = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c == 0x2d || c == 0x5f || c == 0x2e || c == 0x7e;
      out.write(plain ? String.fromCharCode(c) : '%${c.toRadixString(16).toUpperCase().padLeft(2, '0')}');
    }
    return out.toString();
  }

  @override
  Future<UploadedAttachment> upload(String name, String mime, Uint8List bytes) async {
    if (name.trim().isEmpty) throw const AttachmentException('invalid_attachment', 'The attachment has no name.');
    if (bytes.isEmpty) throw const AttachmentException('invalid_attachment', 'The attachment is empty.');
    final client = _clientFactory();
    try {
      final request = await client.postUrl(_base()).timeout(timeout);
      request.headers
        ..set(HttpHeaders.authorizationHeader, 'Bearer $apiKey')
        ..set(HttpHeaders.contentTypeHeader, mime.trim().isEmpty ? 'application/octet-stream' : mime.trim())
        ..set('X-File-Name', encodeName(name.trim()));
      request.contentLength = bytes.length;
      request.add(bytes);
      final response = await request.close().timeout(timeout);
      final body = await response.transform(utf8.decoder).join().timeout(timeout);
      if (response.statusCode < 200 || response.statusCode >= 300) throw _serverError(response.statusCode, body);
      try {
        final json = jsonDecode(body) as Map<String, dynamic>;
        return UploadedAttachment(
          ref: json['ref'] as String,
          name: json['name'] as String? ?? name,
          mime: json['mime'] as String? ?? mime,
          size: (json['size'] as num?)?.toInt() ?? bytes.length,
        );
      } catch (_) {
        throw const AttachmentException('MALFORMED', 'The server sent an unexpected reply to the upload.');
      }
    } on AttachmentException {
      rethrow;
    } on TimeoutException {
      throw const AttachmentException('NETWORK', 'The upload timed out. Check your connection and try again.');
    } on SocketException catch (e) {
      throw AttachmentException('NETWORK', 'Could not reach the server: ${e.message}');
    } on HandshakeException {
      throw const AttachmentException('NETWORK', 'The secure connection to the server failed.');
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<Uint8List> fetch(String ref) async {
    if (!_validRef.hasMatch(ref)) throw const AttachmentException('invalid_attachment', 'That is not a valid attachment reference.');
    final base = _base();
    final uri = base.replace(path: '${base.path}/$ref');
    final client = _clientFactory();
    try {
      final request = await client.getUrl(uri).timeout(timeout);
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $apiKey');
      final response = await request.close().timeout(timeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        final body = await response.transform(utf8.decoder).join().timeout(timeout);
        throw _serverError(response.statusCode, body);
      }
      final builder = BytesBuilder(copy: false);
      await for (final chunk in response.timeout(timeout)) {
        builder.add(chunk);
      }
      return builder.takeBytes();
    } on AttachmentException {
      rethrow;
    } on TimeoutException {
      throw const AttachmentException('NETWORK', 'The download timed out.');
    } on SocketException catch (e) {
      throw AttachmentException('NETWORK', 'Could not reach the server: ${e.message}');
    } finally {
      client.close(force: true);
    }
  }

  static AttachmentException _serverError(int status, String body) {
    String? code;
    String? message;
    try {
      final error = (jsonDecode(body) as Map<String, dynamic>)['error'] as Map<String, dynamic>;
      code = error['code'] as String?;
      message = error['message'] as String?;
    } catch (_) {}
    code ??= switch (status) {
      401 => 'MISSING_KEY',
      403 => 'INVALID_KEY',
      404 => 'ATTACHMENT_NOT_FOUND',
      413 => 'ATTACHMENT_TOO_LARGE',
      415 => 'ATTACHMENT_UNSUPPORTED',
      429 => 'TOO_MANY_ATTEMPTS',
      _ => 'HTTP_ERROR',
    };
    return AttachmentException(code, message ?? 'The server answered $status.');
  }
}

class AttachmentCache {
  AttachmentCache(this._transport);

  final AttachmentTransport _transport;
  final Map<String, Future<Uint8List>> _entries = {};
  static const _limit = 40;

  Future<Uint8List> load(String ref) {
    final existing = _entries[ref];
    if (existing != null) return existing;
    if (_entries.length >= _limit) _entries.remove(_entries.keys.first);
    final future = _transport.fetch(ref);
    _entries[ref] = future;
    future.catchError((Object _) {
      _entries.remove(ref);
      return Uint8List(0);
    });
    return future;
  }

  void remember(String ref, Uint8List bytes) {
    if (_entries.length >= _limit) _entries.remove(_entries.keys.first);
    _entries[ref] = Future.value(bytes);
  }
}

final attachmentTransportProvider = Provider<AttachmentTransport>((ref) {
  final cfg = ref.watch(settingsControllerProvider);
  return HttpAttachmentTransport(host: cfg.host, apiKey: cfg.apiKey ?? '', allowInsecure: cfg.allowInsecureWs);
});

final attachmentCacheProvider = Provider<AttachmentCache>((ref) => AttachmentCache(ref.watch(attachmentTransportProvider)));
