import 'dart:async';
import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart' show XFile;

import '../../chat/chat_controller.dart';
import '../../chat/draft_controller.dart';
import '../../chat/vision_gate.dart';
import '../../models/models_controller.dart';
import '../../services/attachments/attachment_picker.dart';
import '../../services/attachments/attachment_rules.dart';
import '../../services/attachments/attachment_service.dart';
import '../theme/jarvis_theme.dart';

enum AttachSource { camera, gallery, files }

Future<void> showAttachSheet(BuildContext context, WidgetRef ref) async {
  final choice = await showModalBottomSheet<AttachSource>(
    context: context,
    builder: (context) => SafeArea(
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        ListTile(
          key: const ValueKey('attach-camera'),
          leading: const Icon(Icons.photo_camera_outlined),
          title: const Text('Take a photo'),
          onTap: () => Navigator.of(context).pop(AttachSource.camera),
        ),
        ListTile(
          key: const ValueKey('attach-gallery'),
          leading: const Icon(Icons.photo_library_outlined),
          title: const Text('Choose photos'),
          onTap: () => Navigator.of(context).pop(AttachSource.gallery),
        ),
        ListTile(
          key: const ValueKey('attach-files'),
          leading: const Icon(Icons.attach_file),
          title: const Text('Choose files'),
          subtitle: const Text('Text, code, JSON, CSV and other plain-text files', style: JarvisText.caption),
          onTap: () => Navigator.of(context).pop(AttachSource.files),
        ),
      ]),
    ),
  );
  if (choice == null) return;
  await pickAttachments(ref, choice);
}

Future<void> pickAttachments(WidgetRef ref, AttachSource source) async {
  final picker = ref.read(attachmentPickerProvider);
  final draft = ref.read(draftControllerProvider.notifier);
  try {
    final List<XFile> picked = switch (source) {
      AttachSource.camera => await picker.camera(),
      AttachSource.gallery => await picker.gallery(),
      AttachSource.files => await picker.files(),
    };
    if (picked.isEmpty) return;
    await draft.addFiles(picked);
    if (ref.read(draftControllerProvider).hasImages) {
      final models = ref.read(modelsControllerProvider);
      if (!models.loadedOnce && !models.loading) unawaited(ref.read(modelsControllerProvider.notifier).refresh());
    }
  } on PlatformException catch (e) {
    draft.setNotice(AttachmentIssue('PICKER', _pickerMessage(source, e)));
  } catch (e) {
    draft.setNotice(AttachmentIssue('PICKER', 'Could not attach that: $e'));
  }
}

String _pickerMessage(AttachSource source, PlatformException e) {
  if (source == AttachSource.camera) {
    return switch (e.code) {
      'camera_access_denied' => 'Camera access was denied. Allow it in the app settings to take photos.',
      'no_available_camera' => 'No camera is available on this device.',
      _ => 'The camera could not be opened.',
    };
  }
  return 'Could not open the picker${e.message == null ? '' : ': ${e.message}'}';
}

class AttachmentChips extends ConsumerWidget {
  const AttachmentChips({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final draft = ref.watch(draftControllerProvider);
    final vision = ref.watch(visionBlockProvider);
    final notice = draft.notice;
    if (draft.attachments.isEmpty && notice == null) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (draft.attachments.isNotEmpty)
          SizedBox(
            height: 82,
            child: ShaderMask(
              blendMode: BlendMode.dstIn,
              shaderCallback: (rect) => const LinearGradient(
                colors: [Colors.white, Colors.white, Colors.transparent],
                stops: [0, 0.9, 1],
              ).createShader(rect),
              child: ListView.separated(
                key: const ValueKey('draft-attachments'),
                scrollDirection: Axis.horizontal,
                clipBehavior: Clip.none,
                padding: const EdgeInsets.only(bottom: JarvisSpace.xs, top: 12, right: 40),
                itemCount: draft.attachments.length,
                separatorBuilder: (_, _) => const SizedBox(width: JarvisSpace.sm),
                itemBuilder: (context, i) => DraftChip(attachment: draft.attachments[i]),
              ),
            ),
          ),
        if (notice != null)
          _Notice(key: const ValueKey('attachment-notice'), text: notice.message, onDismiss: () => ref.read(draftControllerProvider.notifier).setNotice(null)),
        if (vision != null && notice == null) _Notice(key: const ValueKey('vision-notice'), text: vision.message),
      ],
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice({super.key, required this.text, this.onDismiss});

  final String text;
  final VoidCallback? onDismiss;

  @override
  Widget build(BuildContext context) => Semantics(
        liveRegion: true,
        child: Container(
          margin: const EdgeInsets.only(bottom: JarvisSpace.xs),
          padding: const EdgeInsets.fromLTRB(JarvisSpace.md, 6, 4, 6),
          decoration: BoxDecoration(color: JarvisSurface.warnPanel, border: Border.all(color: JarvisColors.amber.withValues(alpha: 0.6)), borderRadius: BorderRadius.circular(JarvisRadius.md)),
          child: Row(children: [
            const Icon(Icons.info_outline, size: 16, color: JarvisColors.amber),
            const SizedBox(width: 8),
            Expanded(child: Text(text, style: const TextStyle(color: JarvisColors.amber, fontSize: 12.5))),
            if (onDismiss != null)
              IconButton(
                tooltip: 'Dismiss',
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.close, size: 16, color: JarvisColors.amber),
                onPressed: onDismiss,
              ),
          ]),
        ),
      );
}

class DraftChip extends ConsumerWidget {
  const DraftChip({super.key, required this.attachment});

  final DraftAttachment attachment;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final a = attachment;
    final failed = a.status == DraftStatus.error;
    final uploading = a.status == DraftStatus.uploading;
    final border = failed ? JarvisColors.danger : JarvisColors.hairline;
    final body = a.isImage && a.bytes != null
        ? ClipRRect(
            borderRadius: BorderRadius.circular(JarvisRadius.md),
            child: Image.memory(a.bytes!, width: 64, height: 64, fit: BoxFit.cover, gaplessPlayback: true, errorBuilder: (_, _, _) => const SizedBox(width: 64, height: 64, child: Icon(Icons.broken_image_outlined))),
          )
        : Container(
            width: 120,
            height: 64,
            padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.sm, vertical: 4),
            decoration: BoxDecoration(color: JarvisColors.panelRaised, borderRadius: BorderRadius.circular(JarvisRadius.md)),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisAlignment: MainAxisAlignment.center, children: [
              const Icon(Icons.description_outlined, size: 16, color: JarvisColors.cyan),
              Text(a.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.label.copyWith(fontSize: 12)),
              Text(formatBytes(a.size), style: JarvisText.monoSmall.copyWith(fontSize: 10)),
            ]),
          );
    return Semantics(
      label: '${a.name}, ${failed ? 'upload failed' : uploading ? 'uploading' : 'attached'}',
      child: Container(
        key: ValueKey('draft-${a.id}'),
        decoration: BoxDecoration(border: Border.all(color: border), borderRadius: BorderRadius.circular(JarvisRadius.md + 1)),
        child: Stack(clipBehavior: Clip.none, children: [
          body,
          if (uploading)
            Positioned.fill(
              child: DecoratedBox(
                decoration: BoxDecoration(color: JarvisColors.void_.withValues(alpha: 0.55), borderRadius: BorderRadius.circular(JarvisRadius.md)),
                child: const Center(child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))),
              ),
            ),
          if (failed)
            Positioned.fill(
              child: Tooltip(
                message: a.error ?? 'Upload failed. Tap to retry.',
                child: InkWell(
                  key: ValueKey('retry-${a.id}'),
                  borderRadius: BorderRadius.circular(JarvisRadius.md),
                  onTap: () => ref.read(draftControllerProvider.notifier).retry(a.id),
                  child: Container(
                    decoration: BoxDecoration(color: JarvisSurface.dangerPanel.withValues(alpha: 0.85), borderRadius: BorderRadius.circular(JarvisRadius.md)),
                    child: const Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                      Icon(Icons.refresh, color: JarvisColors.danger, size: 20),
                      Text('Retry', style: TextStyle(color: JarvisColors.danger, fontSize: 11)),
                    ]),
                  ),
                ),
              ),
            ),
          Positioned(
            top: -8,
            right: -8,
            child: InkResponse(
              key: ValueKey('remove-${a.id}'),
              radius: 22,
              onTap: () => ref.read(draftControllerProvider.notifier).remove(a.id),
              child: Semantics(
                button: true,
                label: 'Remove ${a.name}',
                child: Container(
                  width: 22,
                  height: 22,
                  decoration: const BoxDecoration(color: JarvisColors.panelRaised, shape: BoxShape.circle),
                  child: const Icon(Icons.close, size: 14, color: JarvisColors.ink),
                ),
              ),
            ),
          ),
        ]),
      ),
    );
  }
}

class MessageAttachments extends StatelessWidget {
  const MessageAttachments({super.key, required this.attachments});

  final List<MessageAttachment> attachments;

  @override
  Widget build(BuildContext context) {
    if (attachments.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Wrap(
        alignment: WrapAlignment.end,
        spacing: 6,
        runSpacing: 6,
        children: [
          for (final a in attachments) a.isImage ? InlineImage(attachment: a) : FileChip(attachment: a),
        ],
      ),
    );
  }
}

class InlineImage extends ConsumerWidget {
  const InlineImage({super.key, required this.attachment});

  final MessageAttachment attachment;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cache = ref.watch(attachmentCacheProvider);
    return FutureBuilder<Uint8List>(
      future: cache.load(attachment.ref),
      builder: (context, snap) {
        final Widget child;
        if (snap.hasData) {
          child = InkWell(
            key: ValueKey('image-${attachment.ref}'),
            onTap: () => showImageViewer(context, attachment, snap.data!),
            child: Image.memory(snap.data!, width: 180, height: 180, fit: BoxFit.cover, errorBuilder: (_, _, _) => _ImagePlaceholder(name: attachment.name, failed: true)),
          );
        } else if (snap.hasError) {
          child = _ImagePlaceholder(key: ValueKey('image-failed-${attachment.ref}'), name: attachment.name, failed: true, detail: '${snap.error}');
        } else {
          child = const _ImagePlaceholder(name: '', failed: false);
        }
        return Semantics(
          image: true,
          label: 'Image ${attachment.name}',
          child: ClipRRect(borderRadius: BorderRadius.circular(JarvisRadius.md), child: child),
        );
      },
    );
  }
}

class _ImagePlaceholder extends StatelessWidget {
  const _ImagePlaceholder({super.key, required this.name, required this.failed, this.detail});

  final String name;
  final bool failed;
  final String? detail;

  @override
  Widget build(BuildContext context) => Container(
        width: 180,
        height: failed ? 112 : 180,
        padding: const EdgeInsets.all(JarvisSpace.sm),
        color: JarvisColors.panel,
        alignment: Alignment.center,
        child: failed
            ? Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                const Icon(Icons.broken_image_outlined, color: JarvisColors.inkMuted),
                const SizedBox(height: 4),
                Text('Image unavailable', style: JarvisText.caption.copyWith(color: JarvisColors.ink)),
                if (name.isNotEmpty) Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.monoSmall),
              ])
            : const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)),
      );
}

Future<void> showImageViewer(BuildContext context, MessageAttachment a, Uint8List bytes) {
  return showDialog<void>(
    context: context,
    builder: (context) => Dialog.fullscreen(
      backgroundColor: JarvisColors.void_,
      child: Stack(children: [
        Positioned.fill(child: InteractiveViewer(maxScale: 6, child: Center(child: Image.memory(bytes)))),
        Positioned(
          top: 8,
          left: 8,
          right: 8,
          child: SafeArea(
            child: Row(children: [
              IconButton(tooltip: 'Close', icon: const Icon(Icons.close), onPressed: () => Navigator.of(context).pop()),
              Expanded(child: Text(a.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.label)),
              IconButton(tooltip: 'Save to device', icon: const Icon(Icons.download_outlined), onPressed: () => saveToDevice(context, a.name, bytes, a.mime)),
            ]),
          ),
        ),
      ]),
    ),
  );
}

Future<void> saveToDevice(BuildContext context, String name, Uint8List bytes, String mime) async {
  final messenger = ScaffoldMessenger.maybeOf(context);
  try {
    final saved = await FilePicker.saveFile(fileName: name, bytes: bytes, mimeType: mime);
    if (saved != null) messenger?.showSnackBar(SnackBar(content: Text('Saved $name')));
  } catch (e) {
    messenger?.showSnackBar(SnackBar(content: Text('Could not save $name: $e')));
  }
}

class FileChip extends ConsumerWidget {
  const FileChip({super.key, required this.attachment});

  final MessageAttachment attachment;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final a = attachment;
    return Semantics(
      button: true,
      label: 'File ${a.name}. Double tap to open',
      child: InkWell(
        key: ValueKey('file-${a.ref}'),
        borderRadius: BorderRadius.circular(JarvisRadius.md),
        onTap: () => showTextAttachment(context, a),
        child: Container(
          constraints: const BoxConstraints(maxWidth: 220, minHeight: 44),
          padding: const EdgeInsets.symmetric(horizontal: JarvisSpace.md, vertical: 8),
          decoration: BoxDecoration(color: JarvisColors.panel, border: Border.all(color: JarvisColors.hairline), borderRadius: BorderRadius.circular(JarvisRadius.md)),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            const Icon(Icons.description_outlined, size: 18, color: JarvisColors.cyan),
            const SizedBox(width: 8),
            Flexible(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                Text(a.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.label.copyWith(fontSize: 12.5)),
                if (a.size != null) Text(formatBytes(a.size!), style: JarvisText.monoSmall.copyWith(fontSize: 10)),
              ]),
            ),
          ]),
        ),
      ),
    );
  }
}

Future<void> showTextAttachment(BuildContext context, MessageAttachment a) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (_) => TextAttachmentSheet(attachment: a),
  );
}

class TextAttachmentSheet extends ConsumerStatefulWidget {
  const TextAttachmentSheet({super.key, required this.attachment});

  final MessageAttachment attachment;

  @override
  ConsumerState<TextAttachmentSheet> createState() => _TextAttachmentSheetState();
}

class _TextAttachmentSheetState extends ConsumerState<TextAttachmentSheet> {
  late final Future<Uint8List> _bytes;

  @override
  void initState() {
    super.initState();
    final inline = widget.attachment.inlineText;
    _bytes = inline != null ? Future.value(Uint8List.fromList(utf8.encode(inline))) : ref.read(attachmentCacheProvider).load(widget.attachment.ref);
  }

  @override
  Widget build(BuildContext context) {
    final a = widget.attachment;
    return FutureBuilder<Uint8List>(
      future: _bytes,
      builder: (context, snap) {
        final text = snap.hasData ? utf8.decode(snap.data!, allowMalformed: true) : null;
        return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(JarvisSpace.xl, JarvisSpace.xs, JarvisSpace.sm, JarvisSpace.sm),
            child: Row(children: [
              Expanded(child: Text(a.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: JarvisText.title)),
              IconButton(
                key: const ValueKey('file-copy'),
                tooltip: 'Copy',
                icon: const Icon(Icons.copy_outlined),
                onPressed: text == null
                    ? null
                    : () {
                        unawaited(Clipboard.setData(ClipboardData(text: text)));
                        ScaffoldMessenger.maybeOf(context)?.showSnackBar(const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)));
                      },
              ),
              IconButton(
                key: const ValueKey('file-save'),
                tooltip: 'Save to device',
                icon: const Icon(Icons.download_outlined),
                onPressed: snap.hasData ? () => saveToDevice(context, a.name, snap.data!, a.mime) : null,
              ),
            ]),
          ),
          const Divider(height: 1),
          Flexible(
            child: snap.hasError
                ? Padding(padding: const EdgeInsets.all(JarvisSpace.xl), child: Text('${snap.error}', key: const ValueKey('file-error'), style: JarvisText.bodySmall.copyWith(color: JarvisColors.danger)))
                : text == null
                    ? const Padding(padding: EdgeInsets.all(JarvisSpace.xl), child: Center(child: CircularProgressIndicator(strokeWidth: 2)))
                    : SingleChildScrollView(
                        padding: const EdgeInsets.all(JarvisSpace.lg),
                        child: SelectableText(text, key: const ValueKey('file-text'), style: JarvisText.mono.copyWith(color: JarvisColors.ink, fontSize: 12.5)),
                      ),
          ),
        ]);
      },
    );
  }
}
