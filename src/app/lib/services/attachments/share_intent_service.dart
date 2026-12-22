import 'package:flutter/services.dart';

class SharedFile {
  const SharedFile({required this.path, required this.name, this.mime});

  final String path;
  final String name;
  final String? mime;
}

class SharedContent {
  const SharedContent({this.text, this.files = const []});

  final String? text;
  final List<SharedFile> files;

  bool get isEmpty => (text == null || text!.trim().isEmpty) && files.isEmpty;
}

class ShareIntentService {
  ShareIntentService._();

  static const _channel = MethodChannel('jarvis/share');

  static Future<SharedContent?> consume() async {
    try {
      final raw = await _channel.invokeMapMethod<String, dynamic>('consumeShare');
      if (raw == null) return null;
      return parse(raw);
    } catch (_) {
      return null;
    }
  }

  static SharedContent? parse(Map<String, dynamic> raw) {
    final files = <SharedFile>[
      for (final f in raw['files'] as List<dynamic>? ?? const [])
        if (f is Map && f['path'] is String)
          SharedFile(
            path: f['path'] as String,
            name: (f['name'] as String?) ?? 'attachment',
            mime: f['mime'] as String?,
          ),
    ];
    final content = SharedContent(text: raw['text'] as String?, files: files);
    return content.isEmpty ? null : content;
  }
}
