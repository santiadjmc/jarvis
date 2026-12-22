import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../chat/chat_controller.dart';
import '../../chat/draft_controller.dart';
import '../../chat/vision_gate.dart';
import '../../services/voice/tts_controller.dart';
import '../../services/voice/voice_controller.dart';
import '../models/models_section.dart' show ConversationModelChip;
import '../theme/jarvis_theme.dart';
import 'attachment_widgets.dart';

/// Message input with voice controls. Enter sends, Shift+Enter inserts a
/// newline (desktop hardware keyboards); on phones the keyboard's action key
/// inserts a newline and the send button sends.
class Composer extends ConsumerStatefulWidget {
  const Composer({super.key});

  @override
  ConsumerState<Composer> createState() => _ComposerState();
}

class _ComposerState extends ConsumerState<Composer> {
  final _controller = TextEditingController();
  final _focusNode = FocusNode(debugLabel: 'composer');
  bool _hasText = false;

  @override
  void initState() {
    super.initState();
    _focusNode.onKeyEvent = (node, event) {
      final isEnter = event.logicalKey == LogicalKeyboardKey.enter || event.logicalKey == LogicalKeyboardKey.numpadEnter;
      if (!isEnter || HardwareKeyboard.instance.isShiftPressed) return KeyEventResult.ignored;
      if (event is KeyDownEvent) _send();
      return KeyEventResult.handled;
    };
  }

  void _adoptSharedText(String? text) {
    if (text == null || text.trim().isEmpty) return;
    final current = _controller.text;
    _controller.text = current.trim().isEmpty ? text : '$current\n$text';
    _controller.selection = TextSelection.collapsed(offset: _controller.text.length);
    ref.read(sharedTextProvider.notifier).take();
    setState(() => _hasText = _controller.text.trim().isNotEmpty);
  }

  @override
  void dispose() {
    _controller.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final text = _controller.text;
    final draft = ref.read(draftControllerProvider);
    if (text.trim().isEmpty && draft.ready.isEmpty) return;
    final sent = await ref.read(chatControllerProvider.notifier).send(text);
    // Keep the text if the send was rejected (offline / still answering).
    if (!sent || !mounted) return;
    _controller.clear();
    setState(() => _hasText = false);
    _focusNode.requestFocus();
  }

  @override
  Widget build(BuildContext context) {
    ref.listen<String?>(sharedTextProvider, (_, next) => _adoptSharedText(next));
    final chat = ref.watch(chatControllerProvider);
    final streaming = chat.messages.any((m) => !m.complete);
    final draft = ref.watch(draftControllerProvider);
    final blocked = ref.watch(visionBlockProvider) != null;
    final hasContent = _hasText || draft.ready.isNotEmpty;
    final canSend = hasContent && chat.online && !draft.uploading && !blocked;

    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(JarvisSpace.lg, JarvisSpace.xs, JarvisSpace.lg, JarvisSpace.md),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Align(alignment: Alignment.centerLeft, child: ConversationModelChip()),
            const VoiceStatusLine(),
            const AttachmentChips(),
            Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                const ContinuousVoiceToggle(),
                VoiceButton(onFinalText: (text) => ref.read(chatControllerProvider.notifier).sendVoiceTranscript(text)),
                Expanded(
                  child: TextField(
                    controller: _controller,
                    focusNode: _focusNode,
                    minLines: 1,
                    maxLines: 6,
                    keyboardType: TextInputType.multiline,
                    textInputAction: TextInputAction.newline,
                    onChanged: (v) => setState(() => _hasText = v.trim().isNotEmpty),
                    style: const TextStyle(color: JarvisColors.ink, fontSize: 15),
                    decoration: InputDecoration(
                      hintText: chat.online ? (draft.attachments.isEmpty ? 'Message Jarvis' : 'Add a message') : 'Offline — reconnecting…',
                      helperText: null,
                      suffixIcon: IconButton(
                        key: const ValueKey('attach-button'),
                        tooltip: 'Attach photos or files',
                        icon: const Icon(Icons.attach_file, color: JarvisColors.inkMuted),
                        onPressed: () => showAttachSheet(context, ref),
                      ),
                      contentPadding: const EdgeInsets.symmetric(horizontal: JarvisSpace.lg, vertical: JarvisSpace.md),
                    ),
                  ),
                ),
                const SizedBox(width: JarvisSpace.sm),
                streaming
                    ? IconButton.filledTonal(
                        onPressed: () => ref.read(chatControllerProvider.notifier).cancel(),
                        icon: const Icon(Icons.stop),
                        tooltip: 'Stop',
                        constraints: const BoxConstraints(minWidth: JarvisSpace.minTap, minHeight: JarvisSpace.minTap),
                      )
                    : IconButton.filled(
                        onPressed: canSend ? _send : null,
                        icon: Icon(Icons.arrow_upward, color: canSend ? JarvisColors.void_ : JarvisColors.inkFaint),
                        style: IconButton.styleFrom(
                          backgroundColor: JarvisColors.cyan,
                          disabledBackgroundColor: JarvisColors.panelRaised,
                        ),
                        tooltip: chat.online ? 'Send (Enter)' : 'Send (offline)',
                        constraints: const BoxConstraints(minWidth: JarvisSpace.minTap, minHeight: JarvisSpace.minTap),
                      ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// A single line above the input that says what voice is doing:
/// Listening / Transcribing / Speaking.
class VoiceStatusLine extends ConsumerWidget {
  const VoiceStatusLine({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final voice = ref.watch(voiceControllerProvider).status;
    final speaking = ref.watch(ttsControllerProvider).status == TtsStatus.playing;
    final (IconData, Color, String)? s = switch ((voice, speaking)) {
      (VoiceStatus.listening, _) => (Icons.mic, JarvisColors.danger, 'Listening… tap the mic to finish'),
      (VoiceStatus.transcribing, _) => (Icons.hourglass_top, JarvisColors.amber, 'Transcribing…'),
      (_, true) => (Icons.graphic_eq, JarvisColors.cyan, 'Speaking…'),
      _ => null,
    };
    return AnimatedSize(
      duration: const Duration(milliseconds: 150),
      alignment: Alignment.topCenter,
      child: s == null
          ? const SizedBox(width: double.infinity)
          : Semantics(
              liveRegion: true,
              label: s.$3,
              child: Padding(
                padding: const EdgeInsets.only(bottom: JarvisSpace.xs),
                child: Row(children: [
                  Icon(s.$1, size: 14, color: s.$2),
                  const SizedBox(width: 6),
                  Expanded(child: Text(s.$3, style: JarvisText.monoSmall.copyWith(color: s.$2, fontSize: 11.5))),
                  if (speaking && voice != VoiceStatus.listening)
                    TextButton(
                      onPressed: () => ref.read(ttsControllerProvider.notifier).clear(),
                      style: TextButton.styleFrom(minimumSize: const Size(48, 32), foregroundColor: JarvisColors.cyan),
                      child: const Text('Stop'),
                    ),
                ]),
              ),
            ),
    );
  }
}

class VoiceButton extends ConsumerWidget {
  const VoiceButton({super.key, required this.onFinalText});

  final void Function(String text) onFinalText;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final voice = ref.watch(voiceControllerProvider);
    final notifier = ref.read(voiceControllerProvider.notifier);

    // Show each voice error once (on transition), then clear it.
    ref.listen<String?>(voiceControllerProvider.select((s) => s.error), (previous, next) {
      if (next == null || next == previous) return;
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(next)));
      Future.microtask(notifier.clearError);
    });

    final listening = voice.status == VoiceStatus.listening;
    final transcribing = voice.status == VoiceStatus.transcribing;
    final unavailable = voice.status == VoiceStatus.unavailable;

    final icon = transcribing
        ? const SizedBox(
            width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: JarvisColors.inkMuted))
        : Icon(listening ? Icons.mic : Icons.mic_none,
            color: listening ? JarvisColors.danger : (unavailable ? JarvisColors.inkFaint : JarvisColors.inkMuted));

    return Stack(
      alignment: Alignment.center,
      children: [
        if (listening)
          ExcludeSemantics(
            child: TweenAnimationBuilder<double>(
              tween: Tween(begin: 0, end: voice.soundLevel),
              duration: const Duration(milliseconds: 120),
              builder: (context, level, _) => Transform.scale(
                scale: 1.0 + level * 0.9,
                child: Container(
                  width: 34,
                  height: 34,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: JarvisColors.danger.withValues(alpha: 0.10 + level * 0.25),
                  ),
                ),
              ),
            ),
          ),
        IconButton(
          onPressed: unavailable || transcribing
              ? null
              : () => listening ? notifier.stop() : notifier.start(onFinalText),
          icon: icon,
          constraints: const BoxConstraints(minWidth: JarvisSpace.minTap, minHeight: JarvisSpace.minTap),
          tooltip: unavailable
              ? 'Voice input unavailable'
              : listening
                  ? 'Stop listening'
                  : 'Voice input',
        ),
      ],
    );
  }
}

class ContinuousVoiceToggle extends ConsumerWidget {
  const ContinuousVoiceToggle({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final active = ref.watch(chatControllerProvider.select((s) => s.continuousVoice));
    return IconButton(
      onPressed: () => ref.read(chatControllerProvider.notifier).setContinuousVoice(!active),
      isSelected: active,
      icon: Icon(Icons.loop, color: active ? JarvisColors.cyan : JarvisColors.inkMuted),
      constraints: const BoxConstraints(minWidth: JarvisSpace.minTap, minHeight: JarvisSpace.minTap),
      tooltip: active ? 'Continuous voice mode: on' : 'Continuous voice mode: off',
    );
  }
}
