import 'dart:typed_data';

const maxAttachments = 8;
const maxUploadBytes = 20 * 1024 * 1024;
const maxTextBytes = 256 * 1024;

enum AttachmentKind { image, text }

class AttachmentIssue {
  const AttachmentIssue(this.code, this.message);

  final String code;
  final String message;
}

const imageMimes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

const _textApplicationMimes = {
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/x-sh',
  'application/sql',
  'application/x-ndjson',
  'application/csv',
};

const _textExtensions = {
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'html',
  'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte', 'py', 'rb', 'go', 'rs',
  'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'sql',
  'swift', 'dart', 'lua', 'r', 'pl', 'scala', 'clj', 'ex', 'exs', 'erl', 'hs', 'ml', 'log', 'diff', 'patch',
  'gradle', 'tf', 'proto', 'graphql', 'gql', 'dockerfile', 'makefile',
};

const _extensionMimes = {
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'webp': 'image/webp',
  'gif': 'image/gif',
  'json': 'application/json',
  'md': 'text/markdown',
  'csv': 'text/csv',
  'txt': 'text/plain',
};

String normalizeMime(String mime) => mime.split(';').first.trim().toLowerCase();

String _extensionOf(String name) {
  final base = name.split(RegExp(r'[\\/]')).last.toLowerCase();
  if (base == 'dockerfile' || base == 'makefile') return base;
  final dot = base.lastIndexOf('.');
  return dot == -1 ? '' : base.substring(dot + 1);
}

String guessMime(String name, {String? hint}) {
  final cleaned = normalizeMime(hint ?? '');
  if (cleaned.isNotEmpty && cleaned != 'application/octet-stream') return cleaned;
  return _extensionMimes[_extensionOf(name)] ?? (_textExtensions.contains(_extensionOf(name)) ? 'text/plain' : 'application/octet-stream');
}

AttachmentKind? classifyFile(String mime, String name) {
  final type = normalizeMime(mime);
  if (imageMimes.contains(type)) return AttachmentKind.image;
  if (type.startsWith('image/')) return null;
  if (type.startsWith('text/') || _textApplicationMimes.contains(type)) return AttachmentKind.text;
  if (type.isEmpty || type == 'application/octet-stream' || type.startsWith('application/x-')) {
    return _textExtensions.contains(_extensionOf(name)) ? AttachmentKind.text : null;
  }
  return null;
}

String? sniffImage(Uint8List bytes) {
  bool starts(List<int> values) {
    if (bytes.length < values.length) return false;
    for (var i = 0; i < values.length; i++) {
      if (bytes[i] != values[i]) return false;
    }
    return true;
  }

  bool ascii(int from, String text) {
    if (bytes.length < from + text.length) return false;
    for (var i = 0; i < text.length; i++) {
      if (bytes[from + i] != text.codeUnitAt(i)) return false;
    }
    return true;
  }

  if (starts(const [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(const [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return null;
}

bool looksBinary(Uint8List bytes) {
  final end = bytes.length < 8192 ? bytes.length : 8192;
  for (var i = 0; i < end; i++) {
    if (bytes[i] == 0) return true;
  }
  return false;
}

String formatBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(bytes < 10 * 1024 ? 1 : 0)} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}

class Precheck {
  const Precheck.ok(AttachmentKind this.kind) : issue = null;
  const Precheck.rejected(AttachmentIssue this.issue) : kind = null;

  final AttachmentKind? kind;
  final AttachmentIssue? issue;

  bool get isOk => issue == null;
}

Precheck precheckFile({required String name, required String mime, required int size, required int existing}) {
  if (existing >= maxAttachments) {
    return const Precheck.rejected(AttachmentIssue('TOO_MANY_ATTACHMENTS', 'A message can carry up to $maxAttachments attachments.'));
  }
  final kind = classifyFile(mime, name);
  if (kind == null) {
    return Precheck.rejected(AttachmentIssue(
      'ATTACHMENT_UNSUPPORTED',
      '"$name" cannot be attached. Use a PNG, JPEG, WebP or GIF image, or a text file such as plain text, JSON, Markdown, CSV or source code.',
    ));
  }
  if (size == 0) return Precheck.rejected(AttachmentIssue('ATTACHMENT_UNSUPPORTED', '"$name" is empty.'));
  if (size > maxUploadBytes) {
    return Precheck.rejected(AttachmentIssue(
      'ATTACHMENT_TOO_LARGE',
      '"$name" is ${formatBytes(size)}, over the ${formatBytes(maxUploadBytes)} upload limit.',
    ));
  }
  if (kind == AttachmentKind.text && size > maxTextBytes) {
    return Precheck.rejected(AttachmentIssue(
      'ATTACHMENT_TOO_LARGE',
      '"$name" is ${formatBytes(size)}, over the ${formatBytes(maxTextBytes)} limit for text files.',
    ));
  }
  return Precheck.ok(kind);
}

class ContentCheck {
  const ContentCheck.ok(String this.mime) : issue = null;
  const ContentCheck.rejected(AttachmentIssue this.issue) : mime = null;

  final String? mime;
  final AttachmentIssue? issue;
}

ContentCheck inspectBytes(AttachmentKind kind, String name, Uint8List bytes) {
  if (kind == AttachmentKind.image) {
    final mime = sniffImage(bytes);
    if (mime == null) {
      return ContentCheck.rejected(AttachmentIssue('ATTACHMENT_UNSUPPORTED', '"$name" is not a valid PNG, JPEG, WebP or GIF image.'));
    }
    return ContentCheck.ok(mime);
  }
  if (looksBinary(bytes)) {
    return ContentCheck.rejected(
      AttachmentIssue('ATTACHMENT_UNSUPPORTED', '"$name" looks like a binary file; only images and text files can be attached.'),
    );
  }
  return const ContentCheck.ok('text/plain');
}

bool lacksVision(List<String> capabilities) => capabilities.isNotEmpty && !capabilities.contains('vision');

AttachmentIssue visionIssue(String modelName) =>
    AttachmentIssue('MODEL_NO_VISION', '$modelName cannot read images. Pick another model or remove the images.');
